// @ts-check
(function () {
  // @ts-ignore acquireVsCodeApi is provided by VS Code
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));
  /** @type {any} */
  let state;

  const esc = (/** @type {unknown} */ s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

  const button = (/** @type {string} */ label, /** @type {string} */ type, /** @type {Record<string, string>} */ extra = {}, /** @type {boolean} */ disabled = false, /** @type {string} */ cls = '') =>
    `<button class="${cls}" data-type="${type}" ${Object.entries(extra).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')} ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;

  const badge = (/** @type {string} */ text, /** @type {string} */ kind, /** @type {string} */ title = '') => `<span class="badge ${kind}" title="${esc(title)}">${esc(text)}</span>`;

  const OUTCOMES = {
    trusted: ['Trusted', 'ok'],
    certificate: ['Certificate error', 'bad'],
    network: ['Network error', 'warn'],
    error: ['Failed', 'warn'],
    'not-installed': ['Not installed', 'muted'],
    skipped: ['Not tested', 'muted'],
  };

  function inspectionSection() {
    const checks = state.inspection;
    let summary;
    if (state.inspecting) {
      summary = '<p class="muted">Connecting…</p>';
    } else if (!checks) {
      summary = '<p class="muted">Not checked yet.</p>';
    } else {
      const inspected = checks.filter((/** @type {any} */ c) => c.inspected);
      const vendors = [...new Set(inspected.map((/** @type {any} */ c) => c.vendor).filter(Boolean))];
      const signers = [...new Set(inspected.map((/** @type {any} */ c) => c.signedBy).filter(Boolean))];
      summary = inspected.length
        ? `<p class="callout bad"><strong>TLS inspection detected</strong>${vendors.length ? ` (${esc(vendors.join(', '))})` : ''}: ${inspected.length} of ${checks.length} servers were signed by <strong>${esc(signers.join(', '))}</strong> instead of a public certificate authority.</p>`
        : checks.some((/** @type {any} */ c) => !c.error)
          ? '<p class="callout ok"><strong>No TLS inspection found.</strong> Every server that answered has a public certificate.</p>'
          : '<p class="callout warn"><strong>No server could be reached.</strong> Check the proxy section below.</p>';
      summary += `<table><thead><tr><th>Server</th><th>Result</th><th>Signed by</th><th>Chain (leaf first)</th></tr></thead><tbody>${checks
        .map(
          (/** @type {any} */ c) => `<tr>
            <td>${esc(c.host)}${c.port !== 443 ? `:${c.port}` : ''}</td>
            <td>${c.error ? badge('Cannot connect', 'warn', c.error) : c.inspected ? badge(c.vendor ? `Inspected: ${c.vendor}` : 'Inspected', 'bad', c.problem) : badge('Public CA', 'ok')}${c.nameMismatch ? ` ${badge('Name mismatch', 'warn', c.nameMismatch)}` : ''}</td>
            <td>${esc(c.error ? '' : c.signedBy)}</td>
            <td class="small">${c.error ? esc(c.error) : esc(c.chain.map((/** @type {any} */ x) => x.commonName).join(' ← '))}</td>
          </tr>`,
        )
        .join('')}</tbody></table>`;
    }
    return `<section>
      <h2>1. TLS inspection</h2>
      <p class="muted">Connects to the servers your tools use and shows who signed their certificates. Nothing is trusted or changed.</p>
      ${summary}
      <div class="actions">${button(state.inspecting ? 'Checking…' : 'Check Again', 'checkNetwork', {}, state.inspecting)}</div>
    </section>`;
  }

  function certificateSection() {
    const corp = state.corporate;
    const b = state.bundle;
    const store = state.systemStore;
    const body = corp.length
      ? `<table><thead><tr><th>Corporate certificate</th><th>Valid until</th><th>SHA-256</th><th>In ${esc(store?.source ?? 'OS store')}</th></tr></thead><tbody>${corp
          .map(
            (/** @type {any} */ c) => `<tr>
              <td>${esc(c.commonName)} <span class="muted small">${c.selfSigned ? 'root' : c.isCA ? 'intermediate' : 'not a CA'}</span></td>
              <td>${c.expired ? badge(`Expired ${c.validTo}`, 'bad') : esc(c.validTo)}</td>
              <td class="small mono" title="${esc(c.fingerprint256)}">${esc(c.fingerprint256.slice(0, 23))}…</td>
              <td>${c.inOsStore ? badge('Yes', 'ok') : badge('No', 'muted', 'Tools here use the bundle instead. See "Operating system certificate store" below.')}</td>
            </tr>`,
          )
          .join('')}</tbody></table>
        <p>Bundle: <a href="#" data-type="openBundle" class="mono">${esc(b.file)}</a> — ${b.exists ? `${b.count} certificates (public roots + this computer's store + corporate)` : badge('Not built', 'bad')}
        ${b.missing.length ? badge(`Missing ${b.missing.join(', ')}: rebuild`, 'bad') : ''}</p>`
      : `<p class="callout warn">No corporate certificate chosen yet. ${state.inspection?.some((/** @type {any} */ c) => c.inspected) ? 'TLS inspection was found, so tools need one.' : 'You only need one if your network inspects TLS.'}</p>`;
    return `<section>
      <h2>2. Corporate root certificate</h2>
      <p class="muted">Found in the operating system store or a file from IT. A certificate sent by the network is never trusted on its own.</p>
      ${body}
      <div class="actions">
        ${button(corp.length ? 'Change…' : 'Set Up…', 'chooseCertificate', {}, false, corp.length ? '' : 'primary')}
        ${corp.length ? button('Rebuild Bundle', 'rebuildBundle', {}, !!state.busy.bundle) : ''}
      </div>
    </section>`;
  }

  function toolStatus(/** @type {any} */ t) {
    if (!t.installed) {
      return badge('Not installed', 'muted');
    }
    if (t.pending.length) {
      return badge(`${t.pending.length} change${t.pending.length === 1 ? '' : 's'} needed`, 'warn', t.pending.join('\n'));
    }
    if (t.manual.length) {
      return badge('Manual step', 'warn', t.manual.join('\n'));
    }
    return badge(t.applied ? 'Set up' : 'Nothing to change', 'ok');
  }

  function testCell(/** @type {any} */ t) {
    if (state.busy[t.id] === 'Test') {
      return '<span class="muted">Testing…</span>';
    }
    if (!t.test) {
      return t.installed ? '<span class="muted">—</span>' : '';
    }
    const [label, kind] = OUTCOMES[/** @type {keyof typeof OUTCOMES} */ (t.test.outcome)] ?? ['?', 'muted'];
    return `${badge(label, kind, [t.test.summary, t.test.command ? `$ ${t.test.command}` : ''].filter(Boolean).join('\n'))}${t.test.outcome !== 'trusted' ? `<div class="small muted">${esc(t.test.summary)}</div>` : ''}`;
  }

  function toolsSection() {
    const tools = state.tools;
    if (!tools) {
      return `<section><h2>3. Tools</h2><p class="muted">Looking for installed tools…</p></section>`;
    }
    const installed = tools.filter((/** @type {any} */ t) => t.installed);
    const notInstalled = tools.filter((/** @type {any} */ t) => !t.installed);
    const anyPending = installed.some((/** @type {any} */ t) => t.pending.length);
    const busyAll = !!state.busy.all || !!state.busy.testAll;
    const row = (/** @type {any} */ t) => {
      const busy = state.busy[t.id];
      return `<tr class="${t.installed ? '' : 'dim'}">
        <td><strong>${esc(t.label)}</strong><div class="small muted">${esc(t.description)}</div>
          ${t.notes.map((/** @type {string} */ n) => `<div class="small note">${esc(n)}</div>`).join('')}</td>
        <td class="small">${esc(t.installed ? (t.version ?? 'installed') : '')}</td>
        <td>${toolStatus(t)}</td>
        <td>${testCell(t)}</td>
        <td class="buttons">${
          t.installed
            ? [
                button('Preview', 'preview', { id: t.id }, !!busy),
                button('Apply', 'apply', { id: t.id }, !!busy || (!t.pending.length && !t.manual.length), t.pending.length ? 'primary' : ''),
                t.applied ? button('Undo', 'undo', { id: t.id }, !!busy) : '',
                button('Test', 'test', { id: t.id }, !!busy),
              ].join('')
            : ''
        }</td>
      </tr>`;
    };
    return `<section>
      <h2>3. Tools</h2>
      <p class="muted">Each tool is pointed at the bundle. Preview shows the exact change; every change can be undone. Certificate checks are never turned off.</p>
      <div class="actions">
        ${button('Apply All Needed', 'applyAll', {}, busyAll || !anyPending, anyPending ? 'primary' : '')}
        ${button(state.busy.testAll ? 'Testing…' : 'Test All', 'testAll', {}, busyAll)}
        ${button('Undo All', 'undoAll', {}, busyAll || !tools.some((/** @type {any} */ t) => t.applied) && !state.proxyApplied)}
        ${state.loadingTools ? '<span class="muted">Refreshing…</span>' : ''}
      </div>
      <table class="tools"><thead><tr><th>Tool</th><th>Version</th><th>Setup</th><th>Test</th><th></th></tr></thead>
      <tbody>${installed.map(row).join('')}</tbody></table>
      ${notInstalled.length ? `<p class="small muted">Not installed: ${esc(notInstalled.map((/** @type {any} */ t) => t.label).join(', '))}</p>` : ''}
    </section>`;
  }

  function proxySection() {
    const sources = state.proxies;
    let body;
    if (!sources) {
      body = '<p class="muted">Looking for proxy settings…</p>';
    } else if (!sources.length) {
      body = `<p class="callout ok">No proxy is configured anywhere.${state.inspection?.some((/** @type {any} */ c) => c.inspected) ? ' Traffic is probably inspected transparently (for example by the Zscaler or Netskope client), so tools need no proxy.' : ''}</p>`;
    } else {
      body = `${state.proxyConsistent ? '<p class="callout ok">Every place that sets a proxy agrees.</p>' : '<p class="callout warn"><strong>Tools disagree about the proxy.</strong> Some will connect through a different proxy than others.</p>'}
        <table><thead><tr><th>Where</th><th>HTTPS proxy</th><th>HTTP proxy</th><th>No proxy for</th></tr></thead><tbody>${sources
          .map(
            (/** @type {any} */ s) => `<tr><td>${esc(s.source)}</td><td class="mono small">${esc(s.https ?? (s.pac ? `PAC: ${s.pac}` : ''))}</td><td class="mono small">${esc(s.http ?? '')}</td><td class="small">${esc(s.noProxy ?? '')}</td></tr>`,
          )
          .join('')}</tbody></table>`;
    }
    return `<section>
      <h2>4. Proxy</h2>
      ${body}
      <div class="actions">
        ${button('Use One Proxy Everywhere…', 'useProxy', {}, !!state.busy.proxy)}
        ${state.proxyApplied ? button('Undo Proxy Changes', 'undo', { id: 'proxy' }, !!state.busy.proxy) : ''}
      </div>
    </section>`;
  }

  function render() {
    if (!state) {
      return;
    }
    app.innerHTML = `
      <header>
        <h1>Corporate Network Doctor</h1>
        <div class="actions">${button('Refresh', 'refresh')}${button('Show Log', 'showLog')}</div>
      </header>
      ${inspectionSection()}
      ${certificateSection()}
      ${toolsSection()}
      ${proxySection()}
      <footer class="small muted">Files: <span class="mono">${esc(state.dataDir)}</span> (bundle, managed environment, change journal and backups).</footer>`;
  }

  app.addEventListener('click', (event) => {
    const target = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (event.target).closest('[data-type]'));
    if (!target || (target instanceof HTMLButtonElement && target.disabled)) {
      return;
    }
    event.preventDefault();
    vscode.postMessage({ type: target.dataset.type, id: target.dataset.id });
  });

  window.addEventListener('message', (event) => {
    if (event.data?.type === 'state') {
      state = event.data.state;
      render();
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
