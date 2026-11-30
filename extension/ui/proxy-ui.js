/**
 * Chroma Ad-Blocker - Proxy editor/status UI.
 * Shared by the compact popup summary and the full settings editor.
 */

'use strict';

const ChromaProxyUI = (() => {
  const { $, isSettingsPage, openProxySettings, sendMutation, scrollBehavior } = globalThis.ChromaApp;
  const { appendElement, clearElement, setHidden } = globalThis.ChromaDom;
  const SMART_LINK_HOSTS = ['youtube.com', 'youtu.be', 'twitch.tv', 'netflix.com', 'amazon.com', 'primevideo.com', 'disneyplus.com', 'hulu.com', 'max.com', 'spotify.com'];

  const DOMAIN_HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

  function normalizeProxyDomainInput(input) {
    if (typeof input !== 'string') return null;
    let domain = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (domain.startsWith('*.')) domain = domain.slice(2);
    if (
      !domain ||
      domain.length > 253 ||
      domain.includes(':') ||
      domain.includes(' ') ||
      domain.includes('?') ||
      domain.includes('#') ||
      domain.startsWith('.') ||
      domain.endsWith('.') ||
      !DOMAIN_HOST_RE.test(domain)
    ) {
      return null;
    }
    const labels = domain.split('.');
    const valid = labels.every(label =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9-]+$/i.test(label) &&
      !label.startsWith('-') &&
      !label.endsWith('-')
    );
    return valid ? domain : null;
  }

  function routeSummary(activeDomainCount, isGlobal, isEnabled = true) {
    if (!isEnabled) return 'routing paused';
    return isGlobal ? 'global fallback' : `${activeDomainCount} routed`;
  }

  function setStatusDotState(dot, state) {
    if (!dot) return;
    ['proxy-status-dot--online', 'proxy-status-dot--offline', 'proxy-status-dot--muted']
      .forEach(cls => dot.classList.remove(cls));
    dot.classList.add(`proxy-status-dot--${state}`);
  }

  function appendProxyButton(parent, className, textContent, title = '') {
    const button = appendElement(parent, 'button', className, textContent);
    button.type = 'button';
    if (title) button.title = title;
    button.setAttribute('aria-label', title || textContent);
    return button;
  }

  function appendSwitch(parent, inputClassName, title = '') {
    const label = appendElement(parent, 'label', 'switch switch-sm');
    if (title) label.title = title;
    const input = appendElement(label, 'input', inputClassName);
    input.type = 'checkbox';
    if (title) input.setAttribute('aria-label', title);
    appendElement(label, 'span', 'slider');
    return input;
  }

  function appendStatusLine(parent, statusText = 'Checking...', controlsBuilder = null) {
    const line = appendElement(parent, 'div', 'proxy-status-line');
    appendElement(line, 'span', 'proxy-status-dot proxy-status-dot--muted');
    appendElement(line, 'span', 'proxy-status-text', statusText);
    if (controlsBuilder) controlsBuilder(line);
    return line;
  }

  function updateProxyCardStatusLine(card, pc, isGlobal, ip = null) {
    const txt = card?.querySelector('.proxy-status-text');
    const dot = card?.querySelector('.proxy-status-dot');
    if (!txt || !dot || !pc) return;

    const isEnabled = pc.enabled !== false;
    if (!isEnabled) {
      txt.textContent = 'DISABLED';
      setStatusDotState(dot, 'muted');
      return;
    }

    if (!ip && (
      txt.textContent === 'Checking...' ||
      txt.textContent === 'Verifying...' ||
      txt.textContent === 'Open settings to configure'
    )) return;
    if (!ip && txt.textContent === 'DISABLED') {
      txt.textContent = 'Checking...';
      setStatusDotState(dot, 'muted');
      return;
    }
    if (!ip && txt.textContent.startsWith('Offline')) return;

    const activeDomainCount = (pc.domains || []).filter(d => d.enabled).length;
    const currentIp = ip || txt.textContent.match(/\((.*?)\)/)?.[1] || '';
    const ipSuffix = currentIp ? ` (${currentIp})` : '';

    if (isGlobal) {
      txt.textContent = `GLOBAL PROXY ACTIVE${ipSuffix}`;
      setStatusDotState(dot, 'online');
    } else if (activeDomainCount > 0) {
      txt.textContent = `ROUTING ${activeDomainCount} DOMAIN${activeDomainCount > 1 ? 'S' : ''}${ipSuffix}`;
      setStatusDotState(dot, 'online');
    } else {
      txt.textContent = `CONNECTED${ipSuffix}`;
      setStatusDotState(dot, 'online');
    }
  }

  function updateChromeServiceBypassWarning(globalProxyEnabled) {
    const warning = document.querySelector('.proxy-chrome-service-bypass-warning');
    const toggle = document.querySelector('.proxy-chrome-service-bypass-toggle');
    if (!warning || !toggle) return;
    setHidden(warning, toggle.checked || globalProxyEnabled !== true);
  }

  function globalProxyConfirmMessage() {
    return [
      'Global proxy mode can route all browser traffic through this proxy when no domain-specific route matches.',
      '',
      'Recommended: Chroma will also use WebRTC Leak Protection in Auto mode to prevent WebRTC from bypassing the proxy.',
      '',
      'Enable global proxy mode?'
    ].join('\n');
  }

  async function renderWebRtcControl(container, config = null) {
    config = config || (await notifyBackground({ type: MSG.CONFIG_GET })) || {};
    const row = document.createElement('div');
    row.className = 'protection-list proxy-webrtc-control';

    const info = appendElement(row, 'div', 'toggle-info');
    appendElement(info, 'div', 'name', 'WebRTC Leak Protection');
    appendElement(info, 'div', 'desc', 'Helps prevent calls and other WebRTC connections from revealing your IP address while using a proxy.');

    const select = appendElement(row, 'select', 'chroma-input chroma-input--compact proxy-webrtc-select');
    select.setAttribute('aria-label', 'WebRTC Leak Protection');
    for (const [value, label] of [
      ['off', 'Off'],
      ['auto', 'Auto (Recommended)'],
      ['balanced', 'Balanced'],
      ['strict', 'Strict']
    ]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = ['off', 'auto', 'balanced', 'strict'].includes(config.webRtcLeakProtection)
      ? config.webRtcLeakProtection
      : 'auto';
    select.addEventListener('change', async () => {
      const previous = config.webRtcLeakProtection || 'auto';
      const next = select.value;
      select.disabled = true;
      const result = await sendMutation({
        type: MSG.CONFIG_SET,
        config: { webRtcLeakProtection: next }
      }, 'proxyFeedback');
      if (result) config.webRtcLeakProtection = next;
      else select.value = previous;
      select.disabled = false;
    });

    container.appendChild(row);
  }

  async function renderChromeServiceBypassControl(container, config = null) {
    config = config || (await notifyBackground({ type: MSG.CONFIG_GET })) || {};
    const row = document.createElement('div');
    row.className = 'protection-list proxy-chrome-service-bypass-control';

    const info = appendElement(row, 'label', 'toggle-info');
    info.htmlFor = 'chromeServiceBypass';
    appendElement(info, 'span', 'name', 'Bypass Chrome browser services');
    appendElement(
      info,
      'span',
      'desc',
      'Lets Chrome updates and sign-in connect directly while a global proxy is active. Recommended to keep browser services working.'
    );
    const warning = appendElement(
      info,
      'span',
      'proxy-chrome-service-bypass-warning',
      'Some Chrome-owned browser services may stop working while this is disabled and Global Proxy is active.'
    );

    const toggleLabel = appendElement(row, 'label', 'switch switch-sm');
    toggleLabel.title = 'Bypass Chrome Browser Services';
    const toggle = appendElement(toggleLabel, 'input', 'proxy-chrome-service-bypass-toggle');
    toggle.type = 'checkbox';
    toggle.id = 'chromeServiceBypass';
    toggle.checked = config.chromeServiceProxyBypass !== false;
    toggle.setAttribute('aria-label', 'Bypass Chrome Browser Services');
    appendElement(toggleLabel, 'span', 'slider');

    container.appendChild(row);
    updateChromeServiceBypassWarning(config.globalProxyEnabled);

    toggle.addEventListener('change', async () => {
      const wasChecked = !toggle.checked;
      toggle.disabled = true;
      const result = await sendMutation({
        type: MSG.CONFIG_SET,
        config: { chromeServiceProxyBypass: toggle.checked }
      }, 'proxyFeedback');
      toggle.disabled = false;
      if (!result || result.ok === false) {
        toggle.checked = wasChecked;
        return;
      }
      config.chromeServiceProxyBypass = toggle.checked;
      updateChromeServiceBypassWarning(config.globalProxyEnabled);
    });
  }

  function appendPopupSummaryCard(card, pc, index, { accepted, activeDomainCount, isGlobal, isEnabled }) {
    const body = appendElement(card, 'div', 'proxy-card-body');
    const main = appendElement(body, 'div', 'proxy-main');
    appendElement(main, 'div', 'proxy-title', pc.name || 'Server ' + (index + 1));
    appendElement(main, 'div', 'proxy-endpoint', accepted ? `${pc.host}:${pc.port}` : 'Not configured');
    appendElement(
      main,
      'div',
      'proxy-meta-text',
      `${pc.type || 'PROXY'} \u00b7 ${pc.hasCredentials ? 'credentials saved' : 'no credentials'} \u00b7 ${routeSummary(activeDomainCount, isGlobal, isEnabled)}`
    );
    appendStatusLine(main, accepted ? 'Checking...' : 'Open settings to configure');

    const actions = appendElement(body, 'div', 'proxy-actions');
    if (accepted) {
      appendProxyButton(actions, 'reset-btn proxy-refresh-btn compact-action-btn action-btn', 'Test', 'Test Connection');
      appendProxyButton(actions, 'reset-btn proxy-global-btn compact-action-btn', 'GLOBAL', 'Use as Global Fallback');
      appendSwitch(actions, 'proxy-enabled-toggle', 'Enable Proxy Routing');
    }
  }

  function appendInput(parent, type, className, value, placeholder = '', labelText = placeholder) {
    const field = appendElement(parent, 'label', `form-field${className.includes('proxy-grid-wide') ? ' proxy-grid-wide' : ''}`);
    appendElement(field, 'span', 'field-label', labelText);
    const input = appendElement(field, 'input', className);
    input.type = type;
    input.value = String(value ?? '');
    if (placeholder) input.placeholder = placeholder;
    return input;
  }

  function appendProxyTypeSelect(parent, type) {
    const field = appendElement(parent, 'label', 'form-field proxy-grid-wide');
    appendElement(field, 'span', 'field-label', 'Proxy protocol');
    const select = appendElement(field, 'select', 'chroma-input proxy-type proxy-grid-wide proxy-type-select');
    for (const [value, label] of [
      ['PROXY', 'HTTP (Default)'],
      ['HTTPS', 'HTTPS'],
      ['SOCKS4', 'SOCKS4'],
      ['SOCKS5', 'SOCKS5']
    ]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = ['PROXY', 'HTTPS', 'SOCKS4', 'SOCKS5'].includes(type) ? type : 'PROXY';
    return select;
  }

  function appendEditorCard(card, pc, index, inputGroupId, activeGroupId) {
    const isAccepted = pc.accepted && pc.host && pc.port;

    const inputGroup = appendElement(card, 'div', `proxy-grid proxy-input-group ${isAccepted ? 'is-hidden' : ''}`);
    inputGroup.id = inputGroupId;
    appendProxyTypeSelect(inputGroup, pc.type);
    appendInput(inputGroup, 'text', 'chroma-input proxy-name proxy-grid-wide', pc.name || '', '', 'Display name (optional)');
    appendInput(inputGroup, 'text', 'chroma-input proxy-host', pc.host, 'proxy.example.com or 1.2.3.4', 'Proxy host');
    appendInput(inputGroup, 'text', 'chroma-input proxy-port', pc.port, '8080', 'Port').inputMode = 'numeric';
    appendInput(inputGroup, 'text', 'chroma-input proxy-user', '', '', 'Username (optional)');
    appendInput(inputGroup, 'password', 'chroma-input proxy-pass', '', pc.hasCredentials ? 'Password saved' : '', 'Password (optional)');

    const credentialRow = appendElement(inputGroup, 'div', 'proxy-credential-row');
    appendElement(
      credentialRow,
      'span',
      'proxy-credential-help',
      pc.hasCredentials
        ? 'Credentials saved locally. Leave fields blank to keep them.'
        : 'Credentials are locally obfuscated in extension storage and used only for proxy authentication.'
    );
    appendProxyButton(
      credentialRow,
      `reset-btn proxy-clear-credentials-btn inline-danger-btn ${pc.hasCredentials ? '' : 'is-hidden'}`,
      'Clear credentials'
    );
    appendElement(inputGroup, 'div', 'proxy-auth-note proxy-grid-wide is-hidden', "SOCKS auth isn't supported by Chrome - use IP whitelisting on your provider.");
    appendElement(inputGroup, 'div', 'proxy-error proxy-grid-wide is-hidden');

    const formActions = appendElement(inputGroup, 'div', 'proxy-form-actions');
    appendProxyButton(formActions, 'reset-btn proxy-accept-btn form-submit-btn action-btn action-btn--primary', 'Save proxy');
    appendProxyButton(formActions, `reset-btn proxy-del-server-btn compact-action-btn action-btn${isAccepted ? ' action-btn--danger' : ''}`, isAccepted ? 'Delete proxy' : 'Cancel');

    const activeGroup = appendElement(card, 'div', `proxy-active-group ${isAccepted ? '' : 'is-hidden'}`);
    activeGroup.id = activeGroupId;
    const main = appendElement(activeGroup, 'div', 'proxy-main');
    appendElement(main, 'div', 'proxy-title', `Active: ${pc.name || 'Server ' + (index + 1)}`);
    appendElement(main, 'div', 'proxy-endpoint', `${pc.host}:${pc.port}`);
    appendStatusLine(main, 'Checking...', line => {
      appendProxyButton(line, 'reset-btn proxy-edit-btn compact-action-btn action-btn', 'Edit', 'Edit Server');
      appendProxyButton(line, 'reset-btn proxy-refresh-btn compact-action-btn action-btn', 'Test', 'Test Connection');
      appendProxyButton(line, 'reset-btn proxy-global-btn compact-action-btn action-btn', 'Global fallback', 'Use as global fallback');
      appendProxyButton(line, 'reset-btn proxy-clear-settings-btn inline-danger-btn compact-action-btn action-btn action-btn--danger', 'Clear configuration');
    });

    const enabledControl = appendElement(activeGroup, 'div', 'proxy-enabled-control');
    appendSwitch(enabledControl, 'proxy-enabled-toggle', 'Enable Proxy Routing');

    const domainTools = appendElement(card, 'div', 'proxy-grid-full proxy-domain-tools');
    appendInput(domainTools, 'text', 'chroma-input chroma-input--compact proxy-domain-input', '', 'youtube.com', 'Routed domain');
    appendProxyButton(domainTools, 'reset-btn proxy-add-domain-btn compact-action-btn action-btn', 'Add Domain', 'Add routed domain');
    appendElement(card, 'div', 'proxy-domain-list');
  }

  function isSmartLinkedDomain(host) {
    return SMART_LINK_HOSTS.some(smartHost => host === smartHost || host.endsWith('.' + smartHost));
  }

  function renderDomainRow(domain, { onToggle, onRemove }) {
    const row = document.createElement('div');
    row.className = 'toggle-row proxy-domain-row';

    const info = appendElement(row, 'div', 'toggle-info');
    const name = appendElement(info, 'div', 'name proxy-domain-name', domain.host);
    if (isSmartLinkedDomain(domain.host)) {
      const badge = appendElement(name, 'span', 'badge purple smart-link-badge', 'Smart-Link');
      const isSmartTwitch = domain.host === 'twitch.tv' || domain.host === 'www.twitch.tv';
      badge.title = isSmartTwitch
        ? 'Smart Twitch routing: proxies playback token and HLS manifest endpoints only'
        : 'Automatically routed proxy domain';
    }

    const actions = appendElement(row, 'div', 'proxy-domain-actions');
    const removeBtn = appendElement(actions, 'button', 'reset-btn d-del-btn inline-danger-btn compact-action-btn action-btn action-btn--danger', 'Remove Domain');
    removeBtn.title = 'Remove Domain';
    appendElement(actions, 'span', 'inline-separator');

    const toggleLabel = appendElement(actions, 'label', 'switch switch-sm');
    toggleLabel.title = `Enable ${domain.host}`;
    const toggleInput = appendElement(toggleLabel, 'input', 'd-toggle');
    toggleInput.type = 'checkbox';
    toggleInput.checked = !!domain.enabled;
    toggleInput.setAttribute('aria-label', `Enable ${domain.host}`);
    appendElement(toggleLabel, 'span', 'slider');

    toggleInput.addEventListener('change', onToggle);
    removeBtn.addEventListener('click', onRemove);
    return row;
  }

  function setOnlineStatus({ txt, dot, meta, pc, activeDomainCount, isGlobal, isEnabled = true, ip = '' }) {
    if (!txt || !dot) return;
    const ipSuffix = ip ? ` (${ip})` : '';
    const type = pc.type || 'PROXY';
    const credentials = pc.hasCredentials ? 'credentials saved' : 'no credentials';

    if (!isEnabled) {
      txt.textContent = 'DISABLED';
      if (meta) meta.textContent = `${type} - ${credentials} - routing paused`;
      setStatusDotState(dot, 'muted');
      return;
    } else if (isGlobal) {
      txt.textContent = `GLOBAL PROXY ACTIVE${ipSuffix}`;
      if (meta) meta.textContent = `${type} - ${credentials} - global fallback`;
    } else if (activeDomainCount > 0) {
      txt.textContent = `ROUTING ${activeDomainCount} DOMAIN${activeDomainCount > 1 ? 'S' : ''}${ipSuffix}`;
      if (meta) meta.textContent = `${type} - ${credentials} - ${activeDomainCount} routed`;
    } else {
      txt.textContent = `CONNECTED${ipSuffix}`;
      if (meta) meta.textContent = `${type} - ${credentials} - 0 routed`;
    }
    setStatusDotState(dot, 'online');
  }

  function renderPopupProxyCard(pc, index, proxyConfigState, { saveAllConfigs, applyGlobalButtonState }) {
    const accepted = !!(pc.accepted && pc.host && pc.port);
    const isEnabled = pc.enabled !== false;
    const activeDomainCount = (pc.domains || []).filter(d => d.enabled).length;
    const isGlobal = !!(accepted && proxyConfigState.globalProxyEnabled && proxyConfigState.globalProxyId === pc.id);
    const card = document.createElement('div');
    card.className = 'protection-list proxy-card';
    card.dataset.proxyId = pc.id;
    appendPopupSummaryCard(card, pc, index, { accepted, activeDomainCount, isGlobal, isEnabled });

    const txt = card.querySelector('.proxy-status-text');
    const dot = card.querySelector('.proxy-status-dot');
    const meta = card.querySelector('.proxy-meta-text');
    const refreshBtn = card.querySelector('.proxy-refresh-btn');
    const globalBtn = card.querySelector('.proxy-global-btn');
    const enabledToggle = card.querySelector('.proxy-enabled-toggle');

    const getStatusContext = (ip = '') => ({
      txt,
      dot,
      meta,
      pc,
      activeDomainCount,
      isGlobal: globalBtn?.classList.contains('is-active') === true,
      isEnabled: enabledToggle?.checked !== false,
      ip
    });

    if (globalBtn) {
      globalBtn.classList.toggle('is-active', isGlobal);
      globalBtn.addEventListener('click', async () => {
        if (globalBtn.classList.contains('is-active')) {
          const previousConfig = {
            globalProxyEnabled: proxyConfigState.globalProxyEnabled,
            globalProxyId: proxyConfigState.globalProxyId
          };
          const result = await notifyBackground({
            type: MSG.CONFIG_SET,
            config: { globalProxyEnabled: false, globalProxyId: null }
          });
          if (!result || result.ok === false) {
            Object.assign(proxyConfigState, previousConfig);
            applyGlobalButtonState();
            return;
          }
          proxyConfigState.globalProxyEnabled = false;
          proxyConfigState.globalProxyId = null;
          applyGlobalButtonState();
          return;
        }

        if (typeof confirm === 'function' && !confirm(globalProxyConfirmMessage())) {
          return;
        }
        const wasEnabled = pc.enabled !== false;
        pc.enabled = true;
        if (enabledToggle) enabledToggle.checked = true;
        const saveResult = await saveAllConfigs();
        if (!saveResult || saveResult.ok === false) {
          pc.enabled = wasEnabled;
          if (enabledToggle) enabledToggle.checked = wasEnabled;
          applyGlobalButtonState();
          return;
        }
        const result = await notifyBackground({
          type: MSG.CONFIG_SET,
          config: {
            globalProxyEnabled: true,
            globalProxyId: pc.id
          }
        });
        if (!result || result.ok === false) {
          applyGlobalButtonState();
          if (!wasEnabled && accepted) testConnection();
          return;
        }
        proxyConfigState.globalProxyEnabled = true;
        proxyConfigState.globalProxyId = pc.id;
        applyGlobalButtonState();
        if (!wasEnabled && accepted) testConnection();
      });
    }

    if (enabledToggle) {
      enabledToggle.checked = isEnabled;
      enabledToggle.addEventListener('change', async (e) => {
        const wasEnabled = pc.enabled !== false;
        const nextEnabled = e.target.checked;
        pc.enabled = nextEnabled;
        const result = await saveAllConfigs();
        if (!result || result.ok === false) {
          pc.enabled = wasEnabled;
          e.target.checked = wasEnabled;
        }
        await loadProxyRouterUI();
      });
    }

    const testConnection = async () => {
      if (!accepted || !txt || !dot) return;
      if (pc.enabled === false) {
        setOnlineStatus(getStatusContext());
        return;
      }
      setStatusDotState(dot, 'muted');
      txt.textContent = 'Verifying...';
      const res = await notifyBackground({ type: MSG.PROXY_TEST, proxyId: pc.id });
      if (pc.enabled === false) {
        setOnlineStatus(getStatusContext());
        return;
      }
      if (res && res.ok) {
        setOnlineStatus(getStatusContext(res.ip));
      } else {
        setStatusDotState(dot, 'offline');
        txt.textContent = res ? `Offline (${res.error})` : 'Offline';
      }
    };

    refreshBtn?.addEventListener('click', testConnection);
    if (accepted && isEnabled) {
      testConnection();
    } else if (accepted) {
      setOnlineStatus(getStatusContext());
    }
    return card;
  }

  async function renderPopupSummary(container, addBtn, proxyConfigs) {
    const proxyConfigState = await notifyBackground({ type: MSG.CONFIG_GET }) || {};
    const { saveAllConfigs } = createProxyStore(proxyConfigs);
    if (addBtn) {
      addBtn.title = 'Manage Proxies';
      addBtn.onclick = openProxySettings;
    }

    const applyGlobalButtonState = () => {
      const activeGlobalId = proxyConfigState.globalProxyEnabled ? proxyConfigState.globalProxyId : null;
      container.querySelectorAll('.proxy-card').forEach(card => {
        const cardProxy = proxyConfigs.find(pc => String(pc.id) === card.dataset.proxyId);
        if (!cardProxy) return;
        const isGlobal = activeGlobalId === cardProxy.id;
        card.querySelector('.proxy-global-btn')?.classList.toggle('is-active', isGlobal);
        updateProxyCardStatusLine(card, cardProxy, isGlobal);
      });
    };

    clearElement(container);
    if (proxyConfigs.length === 0) {
      appendElement(container, 'div', 'protection-list proxy-empty', 'No proxy servers configured.');
    } else {
      proxyConfigs.forEach((pc, i) => {
        const card = renderPopupProxyCard(pc, i, proxyConfigState, { saveAllConfigs, applyGlobalButtonState });
        container.appendChild(card);
      });
    }
    applyGlobalButtonState();

    const manage = document.createElement('button');
    manage.className = 'reset-btn proxy-manage-btn';
    manage.textContent = 'Manage proxies';
    manage.addEventListener('click', openProxySettings);
    container.appendChild(manage);
  }

  function normalizeEditorEndpoint(rawHost, rawPort) {
    const host = String(rawHost || '').trim().replace(/^[a-z][a-z0-9+\-.]*:\/\//i, '').replace(/\/.*$/, '');
    const port = String(rawPort || '').trim();
    const lastColon = host.lastIndexOf(':');
    if (lastColon > -1 && host.indexOf(':') === lastColon) {
      const portStr = host.slice(lastColon + 1).trim();
      if (/^\d+$/.test(portStr)) {
        const parsed = Number.parseInt(portStr, 10);
        if (parsed >= 1 && parsed <= 65535) {
          return {
            host: host.slice(0, lastColon).trim(),
            port: String(parsed)
          };
        }
      }
    }
    return { host, port };
  }

  function createProxyStore(proxyConfigs) {
    const buildProxySavePayload = (credentialById = new Map()) => proxyConfigs
      .filter(pc => pc.accepted === true)
      .map(pc => {
        const credential = credentialById.get(pc.id) || {};
        const action = credential.action || pc.credentialAction || 'preserve';
        const out = {
          id: pc.id,
          name: pc.name,
          host: pc.host,
          port: pc.port,
          type: pc.type,
          accepted: pc.accepted,
          enabled: pc.enabled !== false,
          domains: pc.domains,
          credentialAction: action
        };
        if (out.credentialAction === 'replace') {
          out.username = credential.username || '';
          out.password = credential.password || '';
        }
        return out;
      });

    const saveAllConfigs = (credentialById = new Map()) => {
      return sendMutation({ type: MSG.PROXY_CONFIG_SET, proxyConfigs: buildProxySavePayload(credentialById) }, 'proxyFeedback');
    };

    return { saveAllConfigs };
  }

  async function renderSettingsEditor(container, addBtn, proxyConfigs) {
    const { saveAllConfigs } = createProxyStore(proxyConfigs);
    let proxyConfigState = await notifyBackground({ type: MSG.CONFIG_GET }) || {};

    const applyGlobalButtonState = () => {
      const activeGlobalId = proxyConfigState.globalProxyEnabled ? proxyConfigState.globalProxyId : null;
      container.querySelectorAll('.proxy-card').forEach(card => {
        const cardProxy = proxyConfigs.find(pc => String(pc.id) === card.dataset.proxyId);
        const isGlobal = !!(cardProxy && activeGlobalId === cardProxy.id);
        card.querySelector('.proxy-global-btn')?.classList.toggle('is-active', isGlobal);
        setHidden(card.querySelector('.proxy-domain-tools'), isGlobal);
        setHidden(card.querySelector('.proxy-domain-list'), isGlobal);
        updateProxyCardStatusLine(card, cardProxy, isGlobal);
      });
      updateChromeServiceBypassWarning(proxyConfigState.globalProxyEnabled === true);
    };

    const nextProxyId = () => {
      const maxId = proxyConfigs.reduce((max, item) => (
        Number.isSafeInteger(item?.id) ? Math.max(max, item.id) : max
      ), 0);
      return Math.max(Date.now(), maxId + 1);
    };

    const reindexProxyCards = () => {
      container.querySelectorAll('.proxy-card').forEach((cardEl, idx) => {
        cardEl.dataset.index = String(idx);
      });
    };

    const clearGlobalSelectionIfRemoved = (proxyId) => {
      if (proxyConfigState.globalProxyEnabled && proxyConfigState.globalProxyId === proxyId) {
        proxyConfigState.globalProxyEnabled = false;
        proxyConfigState.globalProxyId = null;
        applyGlobalButtonState();
      }
    };

    const renderProxyCard = (pc, index) => {
      const card = document.createElement('div');
      card.className = 'protection-list proxy-card';
      card.dataset.index = index;
      card.dataset.proxyId = pc.id;

      const cardKey = pc.id ?? index;
      const inputGroupId = `proxyInputGroup_${cardKey}`;
      const activeGroupId = `proxyActiveGroup_${cardKey}`;

      appendEditorCard(card, pc, index, inputGroupId, activeGroupId);

      const typeSelect = card.querySelector('.proxy-type');
      const nameInput = card.querySelector('.proxy-name');
      const hostInput = card.querySelector('.proxy-host');
      const portInput = card.querySelector('.proxy-port');
      const userInput = card.querySelector('.proxy-user');
      const passInput = card.querySelector('.proxy-pass');
      const authNote = card.querySelector('.proxy-auth-note');
      const clearCredentialsBtn = card.querySelector('.proxy-clear-credentials-btn');
      const errorEl = card.querySelector('.proxy-error');

      const replaceThisCard = () => {
        card.replaceWith(renderProxyCard(pc, proxyConfigs.indexOf(pc)));
      };

      let pendingCredentialAction = pc.credentialAction || 'preserve';
      let displayedHasCredentials = !!pc.hasCredentials;

      const resetCredentialStateAfterSave = () => {
        pc.credentialAction = 'preserve';
        pendingCredentialAction = 'preserve';
      };

      const showProxyError = (message) => {
        if (!errorEl) return;
        errorEl.textContent = message;
        setHidden(errorEl, !message);
      };

      const clearCredentialInputs = () => {
        userInput.value = '';
        passInput.value = '';
      };

      const updateCredentialHelp = () => {
        const help = card.querySelector('.proxy-credential-help');
        if (help) {
          help.textContent = displayedHasCredentials
            ? 'Credentials saved locally. Leave fields blank to keep them.'
            : 'Credentials are locally obfuscated in extension storage and used only for proxy authentication.';
        }
        if (passInput) passInput.placeholder = displayedHasCredentials ? 'Password saved' : 'Password';
        setHidden(clearCredentialsBtn, !displayedHasCredentials);
      };

      const readCredentialAction = () => {
        const username = userInput.value.trim();
        const password = passInput.value;
        const isSocks = typeSelect.value === 'SOCKS4' || typeSelect.value === 'SOCKS5';
        if (isSocks) return { ok: true, credential: { action: pendingCredentialAction === 'clear' ? 'clear' : 'preserve' } };
        if (username && password) return { ok: true, credential: { action: 'replace', username, password } };
        if (!username && !password) return { ok: true, credential: { action: pendingCredentialAction === 'clear' ? 'clear' : 'preserve' } };
        return { ok: false, error: 'Enter both username and password, or leave both blank to keep saved credentials.' };
      };

      // Chrome's webRequest.onAuthRequired only fires for HTTP(S) 407 challenges,
      // so SOCKS4/5 username+password auth can never succeed - hide the fields.
      let previousType = typeSelect.value;
      const applyAuthVisibility = (fromUserChange = false) => {
        const isSocks = typeSelect.value === 'SOCKS4' || typeSelect.value === 'SOCKS5';
        userInput.disabled = isSocks;
        passInput.disabled = isSocks;
        setHidden(userInput, isSocks);
        setHidden(passInput, isSocks);
        setHidden(userInput.closest('.form-field'), isSocks);
        setHidden(passInput.closest('.form-field'), isSocks);
        if (authNote) {
          authNote.textContent = 'SOCKS username/password auth is not supported by Chrome here. Use provider-side IP allowlisting or an HTTP/HTTPS proxy.';
          setHidden(authNote, !isSocks);
        }
        if (isSocks && fromUserChange && (displayedHasCredentials || userInput.value || passInput.value)) {
          if (typeof confirm === 'function' && !confirm('SOCKS username/password auth is not supported by Chrome here. Clear saved credentials for this proxy?')) {
            typeSelect.value = previousType;
            return applyAuthVisibility(false);
          }
          clearCredentialInputs();
          pendingCredentialAction = 'clear';
          displayedHasCredentials = false;
          updateCredentialHelp();
        }
        previousType = typeSelect.value;
      };
      applyAuthVisibility();
      typeSelect.addEventListener('change', () => applyAuthVisibility(true));
      const domainInput = card.querySelector('.proxy-domain-input');
      const addDomainBtn = card.querySelector('.proxy-add-domain-btn');
      const domainList = card.querySelector('.proxy-domain-list');
      const acceptBtn = card.querySelector('.proxy-accept-btn');
      const clearBtn = card.querySelector('.proxy-clear-settings-btn');
      const delServerBtn = card.querySelector('.proxy-del-server-btn');
      const editBtn = card.querySelector('.proxy-edit-btn');
      const refreshBtn = card.querySelector('.proxy-refresh-btn');
      const globalBtn = card.querySelector('.proxy-global-btn');
      const enabledToggle = card.querySelector('.proxy-enabled-toggle');

      clearCredentialsBtn?.addEventListener('click', async () => {
        showProxyError('');
        const previousState = {
          credentialAction: pc.credentialAction,
          hasCredentials: pc.hasCredentials
        };
        const previousPendingAction = pendingCredentialAction;
        const previousDisplayedHasCredentials = displayedHasCredentials;
        clearCredentialInputs();
        pc.credentialAction = 'clear';
        pc.hasCredentials = false;
        pendingCredentialAction = 'clear';
        displayedHasCredentials = false;
        updateCredentialHelp();
        const result = await saveAllConfigs(new Map([[pc.id, { action: 'clear' }]]));
        if (!result || result.ok === false || result.errors?.length) {
          Object.assign(pc, previousState);
          pendingCredentialAction = previousPendingAction;
          displayedHasCredentials = previousDisplayedHasCredentials;
          updateCredentialHelp();
          showProxyError(result?.error || result?.errors?.[0] || 'Unable to clear saved credentials.');
          return;
        }
        resetCredentialStateAfterSave();
        replaceThisCard();
      });

      const updateGlobalUI = () => {
        if (!globalBtn) return;
        const isGlobal = !!(proxyConfigState.globalProxyEnabled && proxyConfigState.globalProxyId === pc.id);
        globalBtn.classList.toggle('is-active', isGlobal);
        setGlobalDomainVisibility(isGlobal);
        updateStatusLine();
      };

      const updateEnabledUI = () => {
        if (enabledToggle) enabledToggle.checked = pc.enabled !== false;
      };

      const setGlobalDomainVisibility = (isGlobal) => {
        setHidden(card.querySelector('.proxy-domain-tools'), isGlobal);
        setHidden(card.querySelector('.proxy-domain-list'), isGlobal);
      };

      const updateStatusLine = (ip = null) => {
        const isGlobal = globalBtn?.classList.contains('is-active') === true;
        updateProxyCardStatusLine(card, pc, isGlobal, ip);
      };

      const testConnection = async () => {
        const dot = card.querySelector('.proxy-status-dot');
        const txt = card.querySelector('.proxy-status-text');
        if (!dot || !txt) return;
        if (pc.enabled === false) {
          updateStatusLine();
          return;
        }

        setStatusDotState(dot, 'muted');
        txt.textContent = 'Verifying...';

        const res = await notifyBackground({ type: MSG.PROXY_TEST, proxyId: pc.id });
        if (pc.enabled === false) {
          updateStatusLine();
          return;
        }
        if (res && res.ok) {
          updateStatusLine(res.ip);
        } else {
          setStatusDotState(dot, 'offline');
          txt.textContent = res ? `Offline (${res.error})` : 'Offline';
        }
      };

      const renderDomains = () => {
        clearElement(domainList);
        if (!pc.domains || pc.domains.length === 0) {
          const emptyRow = appendElement(domainList, 'div', 'toggle-row loading-row');
          appendElement(emptyRow, 'span', 'loading-text', 'No domains.');
          return;
        }

        pc.domains.forEach((d) => {
          const dRow = renderDomainRow(d, {
            onToggle: async (e) => {
              showProxyError('');
              const wasEnabled = d.enabled;
              const nextEnabled = e.target.checked;
              d.enabled = nextEnabled;
              if (pc.accepted) {
                const result = await saveAllConfigs();
                if (!result || result.ok === false || result.errors?.length) {
                  d.enabled = wasEnabled;
                  e.target.checked = wasEnabled;
                  showProxyError(result?.error || result?.errors?.[0] || 'Unable to update domain setting.');
                  return;
                }
              }
              updateStatusLine();
            },
            onRemove: async () => {
              showProxyError('');
              const currentIdx = pc.domains.indexOf(d);
              if (currentIdx === -1) return;
              pc.domains.splice(currentIdx, 1);
              if (pc.accepted) {
                const result = await saveAllConfigs();
                if (!result || result.ok === false || result.errors?.length) {
                  if (!pc.domains.includes(d)) {
                    pc.domains.splice(Math.min(currentIdx, pc.domains.length), 0, d);
                  }
                  renderDomains();
                  showProxyError(result?.error || result?.errors?.[0] || 'Unable to remove domain.');
                  return;
                }
              }
              renderDomains();
              updateStatusLine();
            }
          });

          domainList.appendChild(dRow);
        });
      };

      renderDomains();
      updateEnabledUI();

      if (pc.accepted && pc.host && pc.port) {
        if (pc.enabled !== false) testConnection();
        updateGlobalUI();
      }

      globalBtn?.addEventListener('click', async () => {
        if (globalBtn.classList.contains('is-active')) {
          const previousConfig = {
            globalProxyEnabled: proxyConfigState.globalProxyEnabled,
            globalProxyId: proxyConfigState.globalProxyId
          };
          proxyConfigState.globalProxyEnabled = false;
          proxyConfigState.globalProxyId = null;
          applyGlobalButtonState();
          const result = await notifyBackground({
            type: MSG.CONFIG_SET,
            config: { globalProxyEnabled: false, globalProxyId: null }
          });
          if (!result || result.ok === false) {
            Object.assign(proxyConfigState, previousConfig);
            applyGlobalButtonState();
            return;
          }
          return;
        }

        if (typeof confirm === 'function' && !confirm(globalProxyConfirmMessage())) {
          return;
        }
        const previousConfig = {
          globalProxyEnabled: proxyConfigState.globalProxyEnabled,
          globalProxyId: proxyConfigState.globalProxyId
        };
        const wasEnabled = pc.enabled !== false;
        const txt = card.querySelector('.proxy-status-text');
        const dot = card.querySelector('.proxy-status-dot');
        const previousText = txt?.textContent;
        const previousDotClass = dot?.className;
        pc.enabled = true;
        updateEnabledUI();
        if (!wasEnabled && txt && dot) {
          setStatusDotState(dot, 'muted');
          txt.textContent = 'Checking...';
        }
        proxyConfigState.globalProxyEnabled = true;
        proxyConfigState.globalProxyId = pc.id;
        applyGlobalButtonState();
        const saveResult = await saveAllConfigs();
        if (!saveResult || saveResult.ok === false) {
          pc.enabled = wasEnabled;
          updateEnabledUI();
          Object.assign(proxyConfigState, previousConfig);
          applyGlobalButtonState();
          if (txt && previousText !== undefined) txt.textContent = previousText;
          if (dot && previousDotClass !== undefined) dot.className = previousDotClass;
          return;
        }
        const result = await notifyBackground({
          type: MSG.CONFIG_SET,
          config: {
            globalProxyEnabled: true,
            globalProxyId: pc.id
          }
        });
        if (!result || result.ok === false) {
          Object.assign(proxyConfigState, previousConfig);
          applyGlobalButtonState();
          if (!wasEnabled && pc.accepted && pc.host && pc.port) testConnection();
          return;
        }
        if (!wasEnabled && pc.accepted && pc.host && pc.port) testConnection();
      });

      enabledToggle?.addEventListener('change', async (e) => {
        const wasEnabled = pc.enabled !== false;
        const nextEnabled = e.target.checked;
        const txt = card.querySelector('.proxy-status-text');
        const dot = card.querySelector('.proxy-status-dot');
        const previousText = txt?.textContent;
        const previousDotClass = dot?.className;
        pc.enabled = nextEnabled;
        if (!nextEnabled) {
          updateStatusLine();
        } else if (!wasEnabled && txt && dot) {
          setStatusDotState(dot, 'muted');
          txt.textContent = 'Checking...';
        }
        const result = await saveAllConfigs();
        if (!result || result.ok === false) {
          pc.enabled = wasEnabled;
          e.target.checked = wasEnabled;
          if (txt && previousText !== undefined) txt.textContent = previousText;
          if (dot && previousDotClass !== undefined) dot.className = previousDotClass;
          return;
        }
        if (nextEnabled && !wasEnabled && pc.accepted && pc.host && pc.port) {
          testConnection();
        }
      });

      acceptBtn.addEventListener('click', async () => {
        showProxyError('');
        const credentialResult = readCredentialAction();
        if (!credentialResult.ok) {
          showProxyError(credentialResult.error);
          return;
        }
        const { host, port } = normalizeEditorEndpoint(hostInput.value, portInput.value);
        const previousState = {
          name: pc.name,
          type: pc.type,
          host: pc.host,
          port: pc.port,
          enabled: pc.enabled,
          accepted: pc.accepted,
          hasCredentials: pc.hasCredentials,
          credentialAction: pc.credentialAction
        };
        pc.name = nameInput.value.trim();
        pc.type = typeSelect.value;
        pc.host = host;
        pc.port = port;
        pc.enabled = pc.enabled !== false;
        pc.accepted = true;

        const result = await saveAllConfigs(new Map([[pc.id, credentialResult.credential]])); // Force immediate save and wait for background to sync
        if (!result || result.ok === false || result.errors?.length) {
          Object.assign(pc, previousState);
          showProxyError(result?.error || result?.errors?.[0] || 'Unable to save proxy settings.');
          return;
        }
        if (credentialResult.credential.action === 'replace') pc.hasCredentials = true;
        if (credentialResult.credential.action === 'clear') pc.hasCredentials = false;
        clearCredentialInputs();
        resetCredentialStateAfterSave();

        replaceThisCard();
      });

      clearBtn.addEventListener('click', async () => {
        showProxyError('');
        const previousState = {
          accepted: pc.accepted,
          hasCredentials: pc.hasCredentials,
          credentialAction: pc.credentialAction
        };
        pc.accepted = false;
        const result = await saveAllConfigs();
        if (!result || result.ok === false || result.errors?.length) {
          Object.assign(pc, previousState);
          showProxyError(result?.error || result?.errors?.[0] || 'Unable to clear proxy settings.');
          return;
        }
        pc.hasCredentials = false;
        clearCredentialInputs();
        resetCredentialStateAfterSave();
        replaceThisCard();
        clearGlobalSelectionIfRemoved(pc.id);
      });

      editBtn?.addEventListener('click', () => {
        const inputGroup = card.querySelector('.proxy-input-group');
        const activeGroup = card.querySelector('.proxy-active-group');
        setHidden(inputGroup, false);
        setHidden(activeGroup, true);
        hostInput.focus?.();
      });

      delServerBtn.addEventListener('click', async () => {
        showProxyError('');
        const idx = proxyConfigs.findIndex(p => p.id === pc.id);
        if (idx === -1) return;
        const [removed] = proxyConfigs.splice(idx, 1);
        if (removed.accepted === true) {
          const result = await saveAllConfigs();
          if (!result || result.ok === false || result.errors?.length) {
            proxyConfigs.splice(Math.min(idx, proxyConfigs.length), 0, removed);
            showProxyError(result?.error || result?.errors?.[0] || 'Unable to delete proxy.');
            return;
          }
        }
        clearGlobalSelectionIfRemoved(removed.id);
        if (proxyConfigs.length === 0) {
          await renderAll();
        } else {
          card.remove();
          reindexProxyCards();
        }
      });

      refreshBtn?.addEventListener('click', testConnection);

      addDomainBtn.addEventListener('click', async () => {
        showProxyError('');
        const rawInput = domainInput.value;
        if (!rawInput.trim()) return;
        const d = normalizeProxyDomainInput(rawInput);
        if (!d) {
          const msg = 'Enter a valid domain name (for example, youtube.com).';
          showProxyError(msg);
          const feedback = $('proxyFeedback');
          if (feedback) feedback.textContent = msg;
          return;
        }
        const feedback = $('proxyFeedback');
        if (feedback) feedback.textContent = '';
        if (!pc.domains) pc.domains = [];
        if (pc.domains.find(x => x.host === d)) {
          domainInput.value = '';
          return;
        }
        const entry = { host: d, enabled: true };
        pc.domains.push(entry);
        domainInput.value = '';
        if (pc.accepted) {
          const result = await saveAllConfigs();
          if (!result || result.ok === false || result.errors?.length) {
            const addedIdx = pc.domains.indexOf(entry);
            if (addedIdx > -1) pc.domains.splice(addedIdx, 1);
            domainInput.value = rawInput;
            showProxyError(result?.error || result?.errors?.[0] || 'Unable to save routed domain.');
            return;
          }
        }
        renderDomains();
        updateStatusLine();
      });

      domainInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') addDomainBtn.click();
      });

      return card;
    };

    const renderAll = async () => {
      clearElement(container);
      if (proxyConfigs.length === 0) {
        const empty = appendElement(container, 'div', 'protection-list settings-empty-state');
        empty.classList.add('proxy-empty');
        appendElement(empty, 'p', '', 'No proxy servers configured. Add a proxy to route selected websites through it.');
      } else {
        proxyConfigs.forEach((pc, i) => {
          container.appendChild(renderProxyCard(pc, i));
        });
      }
      await renderChromeServiceBypassControl(container, proxyConfigState);
      await renderWebRtcControl(container, proxyConfigState);
    };

    addBtn.onclick = async () => {
      const newPc = {
        id: nextProxyId(),
        type: 'PROXY',
        host: '',
        port: '',
        accepted: false,
        domains: [],
        enabled: true,
        hasCredentials: false,
        credentialAction: 'preserve'
      };
      proxyConfigs.push(newPc);
      container.querySelector('.proxy-empty')?.remove();
      const newCard = container.insertBefore(renderProxyCard(newPc, proxyConfigs.length - 1), container.querySelector('.proxy-chrome-service-bypass-control'));
      newCard?.scrollIntoView?.({ behavior: scrollBehavior() });
      newCard?.querySelector('.proxy-host')?.focus({ preventScroll: true });
    };

    await renderAll();
  }

  async function loadProxyRouterUI() {
    const container = $('proxyRouterContainer');
    const addBtn = $('addProxyServerBtn');
    if (!container) return;

    const settingsMode = isSettingsPage();
    if (settingsMode && !addBtn) return;
    let proxyConfigs = [];
    try {
      const response = await notifyBackground({ type: MSG.PROXY_CONFIG_GET });
      if (!Array.isArray(response)) {
        throw new Error(response?.error || 'Proxy configuration unavailable');
      }
      proxyConfigs = response;
    } catch (error) {
      console.error('Chroma proxy config failed to load:', error);
      clearElement(container);
      appendElement(container, 'div', settingsMode ? 'protection-list proxy-empty hydration-error' : 'protection-list proxy-empty', 'Proxy router unavailable.');
      return;
    }
    proxyConfigs.forEach(pc => {
      pc.credentialAction = 'preserve';
      delete pc.username;
      delete pc.password;
      delete pc.authIv;
      delete pc.authCipher;
    });

    if (!settingsMode) {
      await renderPopupSummary(container, addBtn, proxyConfigs);
      return;
    }

    try {
      await renderSettingsEditor(container, addBtn, proxyConfigs);
    } catch (error) {
      console.error('Chroma proxy editor failed to render:', error);
      clearElement(container);
      appendElement(container, 'div', 'protection-list proxy-empty hydration-error', 'Proxy router unavailable.');
    }
  }

  return { loadProxyRouterUI };
})();

globalThis.ChromaProxyUI = ChromaProxyUI;
