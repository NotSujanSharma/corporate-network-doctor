// @ts-check
// The Network Doctor panel. State comes from the extension (controller.ts); this file only
// draws it. Updates are patched into the page (morph) so focus, scroll and open rows survive.
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));

  /** @type {any} */
  let state;
  /** Which rows are open, and whether tools that are not installed are listed. Kept across reloads. */
  const saved = vscode.getState() ?? {};
  const ui = { open: new Set(/** @type {string[]} */ (saved.open ?? [])), showMissing: !!saved.showMissing };
  const persist = () => vscode.setState({ open: [...ui.open], showMissing: ui.showMissing });

  // ---------------------------------------------------------------- helpers

  const esc = (/** @type {unknown} */ s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const icon = (/** @type {string} */ name, /** @type {string} */ cls = '') => `<span class="codicon codicon-${name} ${cls}" aria-hidden="true"></span>`;
  const spinner = () => icon('loading', 'codicon-modifier-spin');

  /** A button that sends `action` to the extension. */
  const action = (/** @type {{ label: string, action: string, id?: string, icon?: string, kind?: 'primary' | 'secondary' | 'icon' | 'link', disabled?: boolean, title?: string }} */ b) =>
    `<button type="button" class="btn ${b.kind ?? 'secondary'}" data-action="${b.action}" ${b.id ? `data-id="${esc(b.id)}"` : ''} ${b.disabled ? 'disabled' : ''} title="${esc(b.title ?? b.label)}" aria-label="${esc(b.title ?? b.label)}">${b.icon ? icon(b.icon) : ''}${b.kind === 'icon' ? '' : `<span>${esc(b.label)}</span>`}</button>`;

  const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const value = (/** @type {string | undefined} */ v) => (v === undefined ? '<span class="unset">not set</span>' : `<code>${esc(v)}</code>`);

  // ---------------------------------------------------------------- what the page says

  function facts() {
    const checks = state.inspection ?? [];
    const inspected = checks.filter((/** @type {any} */ c) => c.inspected);
    const vendor = inspected.map((/** @type {any} */ c) => c.vendor).find(Boolean);
    const tools = (state.tools ?? []).filter((/** @type {any} */ t) => t.installed);
    const pending = tools.filter((/** @type {any} */ t) => t.pending.length);
    const manual = tools.filter((/** @type {any} */ t) => !t.pending.length && t.manual.length);
    const failing = tools.filter((/** @type {any} */ t) => t.test && t.test.outcome === 'certificate');
    const passing = tools.filter((/** @type {any} */ t) => t.test && t.test.outcome === 'trusted');
    const tested = tools.filter((/** @type {any} */ t) => t.test && t.test.outcome !== 'skipped' && t.test.outcome !== 'not-installed');
    return { checks, inspected, vendor, tools, pending, manual, failing, passing, tested, hasCorporate: state.corporate.length > 0 };
  }

  /** One sentence about where things stand, and the one thing to do next. */
  function verdict() {
    const f = facts();
    const who = f.vendor ?? (f.inspected[0]?.signedBy ? `“${f.inspected[0].signedBy}”` : 'A proxy');
    if (state.inspecting && !state.inspection) {
      return { tone: 'busy', icon: 'loading', text: 'Checking how your network handles HTTPS…' };
    }
    if (!state.inspection && !f.hasCorporate) {
      return { tone: 'idle', icon: 'circle-large-outline', text: 'Your network has not been checked yet.', next: { label: 'Check Network', action: 'checkNetwork' } };
    }
    if (!f.hasCorporate) {
      return f.inspected.length
        ? { tone: 'bad', icon: 'shield', text: `${esc(who)} is inspecting HTTPS on this network. Tools need its root certificate to trust it.`, next: { label: 'Set Up Certificate…', action: 'chooseCertificate' } }
        : { tone: 'good', icon: 'pass', text: 'No TLS inspection found. Your tools should work as they are.', next: undefined };
    }
    if (f.pending.length) {
      return {
        tone: 'warn',
        icon: 'tools',
        text: `${plural(f.pending.length, 'tool')} still ${f.pending.length === 1 ? 'needs' : 'need'} to be pointed at the corporate root.`,
        next: { label: f.pending.length === 1 ? `Set Up ${f.pending[0].label}` : `Set Up ${plural(f.pending.length, 'Tool')}`, action: f.pending.length === 1 ? 'apply' : 'applyAll', id: f.pending.length === 1 ? f.pending[0].id : undefined },
      };
    }
    if (f.failing.length) {
      return { tone: 'bad', icon: 'error', text: `${f.failing.map((/** @type {any} */ t) => esc(t.label)).join(', ')} still ${f.failing.length === 1 ? 'fails' : 'fail'} with a certificate error.`, next: { label: 'Test Again', action: 'testAll' } };
    }
    if (f.manual.length) {
      return { tone: 'warn', icon: 'person', text: `${f.manual.map((/** @type {any} */ t) => esc(t.label)).join(', ')} ${f.manual.length === 1 ? 'needs' : 'need'} a step with administrator rights.`, next: undefined };
    }
    if (!f.tested.length) {
      return { tone: 'good', icon: 'check', text: 'Every installed tool is set up. Run the tests to be sure.', next: { label: 'Test All Tools', action: 'testAll' } };
    }
    return { tone: 'good', icon: 'pass-filled', text: `${plural(f.passing.length, 'tool')} connected through ${esc(who === 'A proxy' ? 'the proxy' : who)} and trusted it.`, next: undefined };
  }

  function steps() {
    const f = facts();
    const proxyOk = !state.proxies || !state.proxies.length || state.proxyConsistent;
    return [
      { key: 'inspection', label: 'Detect', done: !!state.inspection, detail: state.inspection ? (f.inspected.length ? (f.vendor ?? 'Inspected') : 'Not inspected') : 'Not checked' },
      { key: 'certificate', label: 'Certificate', done: f.hasCorporate, detail: f.hasCorporate ? state.corporate[0].commonName : 'Not chosen' },
      { key: 'tools', label: 'Tools', done: f.hasCorporate && !f.pending.length, detail: state.tools ? (f.pending.length ? `${f.pending.length} to set up` : `${f.tools.length} ready`) : '…' },
      { key: 'proxy', label: 'Proxy', done: proxyOk, detail: !state.proxies ? '…' : !state.proxies.length ? 'None' : state.proxyConsistent ? 'Consistent' : 'Disagree' },
    ];
  }

  // ---------------------------------------------------------------- sections

  function header() {
    const v = verdict();
    return `<header class="top" data-key="top">
      <div class="title">
        <h1>Network Doctor</h1>
        <div class="toolbar">
          ${action({ label: 'Refresh', action: 'refresh', icon: 'refresh', kind: 'icon' })}
          ${action({ label: 'Show Log', action: 'showLog', icon: 'output', kind: 'icon' })}
        </div>
      </div>
      <div class="verdict tone-${v.tone}">
        ${v.icon === 'loading' ? spinner() : icon(v.icon)}
        <p>${v.text}</p>
        ${v.next ? action({ ...v.next, kind: 'primary' }) : ''}
      </div>
      <ol class="steps">${steps()
        .map(
          (s, i) => `<li data-key="step-${s.key}"><a href="#${s.key}" class="${s.done ? 'done' : ''}">
            <span class="dot">${s.done ? icon('check') : i + 1}</span>
            <span class="step-text"><span class="step-label">${s.label}</span><span class="step-detail">${esc(s.detail)}</span></span>
          </a></li>`,
        )
        .join('')}</ol>
    </header>`;
  }

  function section(/** @type {string} */ key, /** @type {string} */ title, /** @type {string} */ intro, /** @type {string} */ actions, /** @type {string} */ body) {
    return `<section id="${key}" data-key="section-${key}">
      <div class="section-head"><h2>${title}</h2><div class="section-actions">${actions}</div></div>
      ${intro ? `<p class="intro">${intro}</p>` : ''}
      ${body}
    </section>`;
  }

  /** A list row that can open to show details below it. */
  function row(/** @type {{ key: string, icon: string, tone: string, main: string, aside?: string, actions?: string, details?: string }} */ r) {
    const open = !!r.details && ui.open.has(r.key);
    return `<div class="row ${open ? 'open' : ''} ${r.details ? 'expandable' : ''}" data-key="row-${esc(r.key)}">
      <div class="row-head" ${r.details ? `data-toggle="${esc(r.key)}" role="button" tabindex="0" aria-expanded="${open}"` : ''}>
        <span class="chevron">${r.details ? icon('chevron-right') : ''}</span>
        <span class="status tone-${r.tone}">${r.icon === 'loading' ? spinner() : icon(r.icon)}</span>
        <span class="main">${r.main}</span>
        ${r.aside ? `<span class="aside">${r.aside}</span>` : ''}
        ${r.actions ? `<span class="row-actions">${r.actions}</span>` : ''}
      </div>
      ${r.details ? `<div class="details" ${open ? '' : 'inert'}><div class="details-inner">${r.details}</div></div>` : ''}
    </div>`;
  }

  function inspectionSection() {
    const f = facts();
    let body;
    if (!state.inspection) {
      body = `<p class="empty">${state.inspecting ? `${spinner()} Connecting…` : 'Connects to the servers your tools use and shows who signed their certificates. Nothing is trusted or changed.'}</p>`;
    } else {
      body = `<div class="list">${f.checks
        .map((/** @type {any} */ c) => {
          const host = `${esc(c.host)}${c.port !== 443 ? `<span class="muted">:${c.port}</span>` : ''}`;
          if (c.error) {
            return row({ key: `host-${c.host}`, icon: 'debug-disconnect', tone: 'muted', main: host, aside: '<span class="muted">Could not connect</span>', details: `<p class="mono small">${esc(c.error)}</p>` });
          }
          const chain = `<ol class="chain">${c.chain
            .map((/** @type {any} */ x, /** @type {number} */ i) => `<li>${icon(i === 0 ? 'globe' : 'arrow-small-up')}<span>${esc(x.commonName)}</span><span class="muted small">until ${esc(x.validTo)}</span></li>`)
            .join('')}<li>${icon(c.inspected ? 'shield' : 'verified')}<span>${esc(c.signedBy)}</span><span class="muted small">${c.inspected ? 'not a public root' : 'public root'}</span></li></ol>
            ${c.problem ? `<p class="small muted">Without the corporate root, tools report: <code>${esc(c.problem)}</code></p>` : ''}
            ${c.nameMismatch ? `<p class="small tone-warn">${icon('warning')} ${esc(c.nameMismatch)}</p>` : ''}`;
          return row({
            key: `host-${c.host}`,
            icon: c.inspected ? 'shield' : 'pass',
            tone: c.inspected ? 'bad' : 'good',
            main: host,
            aside: c.inspected ? `<span class="tone-bad">${esc(c.vendor ?? 'Inspected')}</span><span class="muted"> · ${esc(c.signedBy)}</span>` : `<span class="muted">${esc(c.signedBy)}</span>`,
            details: chain,
          });
        })
        .join('')}</div>`;
    }
    return section(
      'inspection',
      'TLS inspection',
      '',
      action({ label: state.inspecting ? 'Checking…' : 'Check Again', action: 'checkNetwork', icon: state.inspecting ? undefined : 'refresh', disabled: state.inspecting }),
      body,
    );
  }

  function certificateSection() {
    const b = state.bundle;
    const store = state.systemStore?.source ?? 'the operating system store';
    let body;
    if (!state.corporate.length) {
      const needed = state.inspection?.some((/** @type {any} */ c) => c.inspected);
      body = `<p class="empty">${needed ? 'Tools need the root certificate that signed the connections above.' : 'Only needed if your network inspects TLS.'} It is looked up in ${esc(store)}, or you choose the file IT gave you. A certificate sent by the network is never trusted on its own.</p>`;
    } else {
      body = `<div class="cert-list">${state.corporate
        .map(
          (/** @type {any} */ c) => `<div class="cert" data-key="cert-${esc(c.fingerprint256)}">
            ${icon('workspace-trusted', c.expired ? 'tone-bad' : 'tone-good')}
            <div class="cert-text">
              <div class="cert-name">${esc(c.commonName)}</div>
              <div class="cert-meta">
                <span>${c.selfSigned ? 'Root' : c.isCA ? 'Intermediate' : 'Not a CA'}</span>
                <span class="${c.expired ? 'tone-bad' : ''}">${c.expired ? 'Expired' : 'Valid until'} ${esc(c.validTo)}</span>
                <span>${c.inOsStore ? `In ${esc(store)}` : `<span class="tone-warn">Not in ${esc(store)}</span>`}</span>
              </div>
              <div class="fingerprint"><code title="SHA-256">${esc(c.fingerprint256)}</code>${'<button type="button" class="btn icon" data-copy="' + esc(c.fingerprint256) + '" title="Copy fingerprint" aria-label="Copy fingerprint">' + icon('copy') + '</button>'}</div>
            </div>
          </div>`,
        )
        .join('')}</div>
        <div class="bundle">
          ${icon('file', 'muted')}
          <span>Bundle <a href="#" data-action="openBundle" class="mono">${esc(b.file)}</a></span>
          <span class="muted">${b.exists ? `${b.count} certificates: public roots, ${esc(store)}, corporate` : '<span class="tone-bad">not built</span>'}</span>
          ${b.missing.length ? `<span class="tone-bad">${icon('warning')} missing ${esc(b.missing.join(', '))}</span>` : ''}
        </div>`;
    }
    const actions = state.corporate.length
      ? `${action({ label: 'Rebuild Bundle', action: 'rebuildBundle', disabled: !!state.busy.bundle, title: 'After IT renews the root, or the operating system store changes' })}${action({ label: 'Change…', action: 'chooseCertificate' })}`
      : action({ label: 'Set Up…', action: 'chooseCertificate', kind: state.inspection?.some((/** @type {any} */ c) => c.inspected) ? 'primary' : 'secondary' });
    return section('certificate', 'Corporate root certificate', '', actions, body);
  }

  const OUTCOME = {
    trusted: { icon: 'pass-filled', tone: 'good', text: 'Trusted' },
    certificate: { icon: 'error', tone: 'bad', text: 'Certificate error' },
    network: { icon: 'debug-disconnect', tone: 'warn', text: 'Network error' },
    error: { icon: 'warning', tone: 'warn', text: 'Failed' },
    'not-installed': { icon: 'circle-slash', tone: 'muted', text: 'Not installed' },
    skipped: { icon: 'circle-large-outline', tone: 'muted', text: 'Not tested' },
  };

  /** The icon and short text a tool row shows: the most important thing first. */
  function toolState(/** @type {any} */ t) {
    const busy = state.busy[t.id];
    if (busy) {
      return { icon: 'loading', tone: 'muted', text: `${busy === 'Test' ? 'Testing' : busy === 'Apply' ? 'Applying' : busy === 'Undo' ? 'Undoing' : busy}…` };
    }
    if (t.pending.length) {
      return { icon: 'circle-large-outline', tone: 'warn', text: plural(t.pending.length, 'change') + ' needed' };
    }
    if (t.test && OUTCOME[/** @type {keyof typeof OUTCOME} */ (t.test.outcome)] && t.test.outcome !== 'skipped') {
      return OUTCOME[/** @type {keyof typeof OUTCOME} */ (t.test.outcome)];
    }
    if (t.manual.length) {
      return { icon: 'person', tone: 'warn', text: 'Needs an admin step' };
    }
    return { icon: 'check', tone: t.applied ? 'good' : 'muted', text: t.applied ? 'Set up' : 'Nothing to change' };
  }

  function toolDetails(/** @type {any} */ t) {
    const parts = [`<p class="muted">${esc(t.description)}</p>`];
    if (t.pending.length) {
      parts.push(`<h3>Changes</h3><ul class="changes">${t.pending
        .map((/** @type {any} */ p) => `<li><span class="mono">${esc(p.label)}</span><span class="change">${value(p.before)}${icon('arrow-right', 'muted')}${value(p.after)}</span></li>`)
        .join('')}</ul>`);
    }
    for (const m of t.manual) {
      parts.push(`<h3>${esc(m.title)}</h3><div class="commands"><pre>${esc(m.commands.join('\n'))}</pre><button type="button" class="btn icon" data-copy="${esc(m.commands.join('\n'))}" title="Copy commands" aria-label="Copy commands">${icon('copy')}</button></div>
        <p class="small muted">Network Doctor does not run these: they need administrator rights. Check them, then run them in a terminal.</p>`);
    }
    if (t.notes.length) {
      parts.push(`<ul class="notes">${t.notes.map((/** @type {string} */ n) => `<li>${icon('info', 'muted')}<span>${esc(n)}</span></li>`).join('')}</ul>`);
    }
    if (t.test) {
      const o = OUTCOME[/** @type {keyof typeof OUTCOME} */ (t.test.outcome)] ?? OUTCOME.error;
      parts.push(`<h3>Last test</h3>
        <p class="test-line tone-${o.tone}">${icon(o.icon)}<span>${esc(t.test.outcome === 'trusted' ? o.text : t.test.summary)}</span></p>
        ${t.test.command ? `<pre class="command">$ ${esc(t.test.command)}</pre>` : ''}
        ${t.test.output && t.test.outcome !== 'trusted' ? `<pre class="output">${esc(t.test.output)}</pre>` : ''}`);
    }
    const busy = !!state.busy[t.id];
    parts.push(`<div class="detail-actions">
      ${action({ label: 'Preview', action: 'preview', id: t.id, icon: 'diff', disabled: busy })}
      ${t.pending.length || t.manual.length ? action({ label: 'Apply', action: 'apply', id: t.id, icon: 'check', kind: t.pending.length ? 'primary' : 'secondary', disabled: busy }) : ''}
      ${t.applied ? action({ label: 'Undo', action: 'undo', id: t.id, icon: 'discard', disabled: busy }) : ''}
      ${action({ label: 'Test', action: 'test', id: t.id, icon: 'play', disabled: busy })}
    </div>`);
    return parts.join('');
  }

  function toolsSection() {
    const f = facts();
    if (!state.tools) {
      return section('tools', 'Tools', '', '', `<p class="empty">${spinner()} Looking for installed tools…</p>`);
    }
    const missing = state.tools.filter((/** @type {any} */ t) => !t.installed);
    const busyAll = !!state.busy.all || !!state.busy.testAll;
    const rows = f.tools
      .map((/** @type {any} */ t) => {
        const s = toolState(t);
        const busy = !!state.busy[t.id];
        return row({
          key: `tool-${t.id}`,
          icon: s.icon,
          tone: s.tone,
          main: `<span class="name">${esc(t.label)}</span><span class="version">${esc(t.version ?? '')}</span>`,
          aside: `<span class="tone-${s.tone === 'muted' ? 'muted' : s.tone}">${esc(s.text)}</span>`,
          actions: [
            t.pending.length ? action({ label: 'Apply', action: 'apply', id: t.id, kind: 'link', disabled: busy }) : '',
            action({ label: 'Preview', action: 'preview', id: t.id, icon: 'diff', kind: 'icon', disabled: busy }),
            t.applied ? action({ label: 'Undo', action: 'undo', id: t.id, icon: 'discard', kind: 'icon', disabled: busy }) : '',
            action({ label: 'Test', action: 'test', id: t.id, icon: 'play', kind: 'icon', disabled: busy }),
          ].join(''),
          details: toolDetails(t),
        });
      })
      .join('');
    const actions = [
      action({ label: state.busy.testAll ? 'Testing…' : 'Test All', action: 'testAll', icon: state.busy.testAll ? undefined : 'run-all', disabled: busyAll }),
      f.pending.length ? action({ label: `Apply All (${f.pending.length})`, action: 'applyAll', disabled: busyAll }) : '',
      state.tools.some((/** @type {any} */ t) => t.applied) || state.proxyApplied ? action({ label: 'Undo All', action: 'undoAll', disabled: busyAll }) : '',
    ].join('');
    const missingList = missing.length
      ? `<button type="button" class="disclosure" data-toggle-missing aria-expanded="${ui.showMissing}">${icon(ui.showMissing ? 'chevron-down' : 'chevron-right')}Not installed (${missing.length})</button>
         ${ui.showMissing ? `<p class="missing">${missing.map((/** @type {any} */ t) => esc(t.label)).join(' · ')}</p>` : ''}`
      : '';
    return section(
      'tools',
      'Tools',
      'Open a row to see exactly what would change. Every change can be undone; certificate checks are never turned off.',
      actions,
      `<div class="list">${rows}</div>${missingList}`,
    );
  }

  function proxySection() {
    const sources = state.proxies;
    let body;
    if (!sources) {
      body = `<p class="empty">${spinner()} Looking for proxy settings…</p>`;
    } else if (!sources.length) {
      body = `<p class="empty">No proxy is set anywhere.${state.inspection?.some((/** @type {any} */ c) => c.inspected) ? ' Traffic is probably inspected transparently (by the Zscaler or Netskope client, for example), so tools need no proxy.' : ''}</p>`;
    } else {
      const values = [...new Set(sources.map((/** @type {any} */ s) => s.https ?? s.http).filter(Boolean))];
      body = `${state.proxyConsistent ? '' : `<p class="callout tone-warn">${icon('warning')}<span>These disagree, so some tools go through a different proxy than others.</span></p>`}
        <div class="list">${sources
          .map((/** @type {any} */ s) =>
            row({
              key: `proxy-${s.source}`,
              icon: s.pac && !s.https ? 'file-code' : values.length > 1 && (s.https ?? s.http) !== values[0] ? 'warning' : 'globe',
              tone: values.length > 1 && (s.https ?? s.http) !== values[0] ? 'warn' : 'muted',
              main: `<span class="name">${esc(s.source)}</span>`,
              aside: `<code>${esc(s.https ?? s.http ?? (s.pac ? `PAC ${s.pac}` : ''))}</code>`,
              details: `<dl class="kv">
                <dt>HTTPS</dt><dd>${value(s.https)}</dd>
                <dt>HTTP</dt><dd>${value(s.http)}</dd>
                <dt>No proxy for</dt><dd>${value(s.noProxy)}</dd>
                ${s.pac ? `<dt>PAC file</dt><dd>${value(s.pac)}<div class="small muted">Command-line tools cannot use a PAC file; ask IT which proxy it points to.</div></dd>` : ''}
              </dl>`,
            }),
          )
          .join('')}</div>`;
    }
    const actions = `${state.proxyApplied ? action({ label: 'Undo', action: 'undo', id: 'proxy', disabled: !!state.busy.proxy }) : ''}${action({ label: 'Use One Proxy…', action: 'useProxy', disabled: !!state.busy.proxy })}`;
    return section('proxy', 'Proxy', '', actions, body);
  }

  function page() {
    return `${header()}
      ${inspectionSection()}
      ${certificateSection()}
      ${toolsSection()}
      ${proxySection()}
      <footer data-key="footer">${icon('folder', 'muted')}<span>Bundle, environment file, change journal and backups are in <code>${esc(state.dataDir)}</code></span></footer>`;
  }

  // ---------------------------------------------------------------- patching the page in place

  const keyOf = (/** @type {Node} */ n) => (n instanceof HTMLElement ? n.dataset.key : undefined);

  /** Makes `from` look like `to`, reusing elements so focus, scroll and transitions are kept. */
  function morph(/** @type {Node} */ from, /** @type {Node} */ to) {
    if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName || keyOf(from) !== keyOf(to)) {
      /** @type {ChildNode} */ (from).replaceWith(to);
      return;
    }
    if (from.nodeType === Node.TEXT_NODE || from.nodeType === Node.COMMENT_NODE) {
      if (from.nodeValue !== to.nodeValue) {
        from.nodeValue = to.nodeValue;
      }
      return;
    }
    const a = /** @type {Element} */ (from);
    const b = /** @type {Element} */ (to);
    for (const attr of [...a.attributes]) {
      if (!b.hasAttribute(attr.name)) {
        a.removeAttribute(attr.name);
      }
    }
    for (const attr of [...b.attributes]) {
      if (a.getAttribute(attr.name) !== attr.value) {
        a.setAttribute(attr.name, attr.value);
      }
    }
    if (a instanceof HTMLButtonElement && b instanceof HTMLButtonElement) {
      a.disabled = b.disabled;
    }
    const keyed = new Map();
    for (const child of a.childNodes) {
      const k = keyOf(child);
      if (k) {
        keyed.set(k, child);
      }
    }
    const wanted = [...b.childNodes];
    wanted.forEach((target, i) => {
      const current = a.childNodes[i];
      const k = keyOf(target);
      if (k) {
        const match = keyed.get(k);
        if (match) {
          if (match !== current) {
            a.insertBefore(match, current ?? null);
          }
          morph(match, target);
        } else {
          a.insertBefore(target, current ?? null);
        }
      } else if (!current) {
        a.appendChild(target);
      } else if (keyOf(current)) {
        a.insertBefore(target, current);
      } else {
        morph(current, target);
      }
    });
    while (a.childNodes.length > wanted.length) {
      /** @type {ChildNode} */ (a.lastChild).remove();
    }
  }

  function render() {
    if (!state) {
      return;
    }
    const next = document.createElement('main');
    next.id = 'app';
    next.innerHTML = page();
    if (!app.querySelector('header')) {
      app.replaceChildren(...next.childNodes);
      return;
    }
    morph(app, next);
  }

  // ---------------------------------------------------------------- events

  function toggle(/** @type {string} */ key) {
    if (ui.open.has(key)) {
      ui.open.delete(key);
    } else {
      ui.open.add(key);
    }
    persist();
    render();
  }

  app.addEventListener('click', (event) => {
    const target = /** @type {HTMLElement} */ (event.target);
    const copy = /** @type {HTMLElement | null} */ (target.closest('[data-copy]'));
    if (copy) {
      void navigator.clipboard.writeText(copy.dataset.copy ?? '');
      copy.classList.add('copied');
      setTimeout(() => copy.classList.remove('copied'), 1200);
      return;
    }
    const act = /** @type {HTMLElement | null} */ (target.closest('[data-action]'));
    if (act) {
      event.preventDefault();
      if (!(act instanceof HTMLButtonElement && act.disabled)) {
        vscode.postMessage({ type: act.dataset.action, id: act.dataset.id });
      }
      return;
    }
    if (target.closest('[data-toggle-missing]')) {
      ui.showMissing = !ui.showMissing;
      persist();
      render();
      return;
    }
    const head = /** @type {HTMLElement | null} */ (target.closest('[data-toggle]'));
    if (head) {
      toggle(head.dataset.toggle ?? '');
      return;
    }
    const step = /** @type {HTMLAnchorElement | null} */ (target.closest('.steps a'));
    if (step) {
      event.preventDefault();
      document.getElementById(step.hash.slice(1))?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    }
  });

  app.addEventListener('keydown', (event) => {
    const head = /** @type {HTMLElement} */ (event.target).closest?.('[data-toggle]');
    if (head && event.target === head && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      toggle(/** @type {HTMLElement} */ (head).dataset.toggle ?? '');
    }
  });

  window.addEventListener('message', (event) => {
    if (event.data?.type === 'state') {
      state = event.data.state;
      render();
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
