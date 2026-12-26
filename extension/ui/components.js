/**
 * Chroma Ad-Blocker - Static UI shell components.
 * Keeps popup/settings markup shared without adding a build step.
 */

'use strict';

const ChromaComponents = (() => {
  const githubIcon = `
    <svg viewBox="0 0 24 24"><path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/></svg>
  `;

  const settingsIcon = `
    <button id="settingsIcon" class="settings-icon" type="button" title="Open Settings" aria-label="Open Settings">
    <svg class="settings-icon__svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="3"></circle>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
    </svg>
    </button>
  `;

  const plusIcon = `
    <svg class="icon-action-btn__icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
      <line x1="12" y1="5" x2="12" y2="19"></line>
      <line x1="5" y1="12" x2="19" y2="12"></line>
    </svg>
  `;

  const guideIcon = `
    <svg class="guide-link__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path>
      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path>
    </svg>
  `;

  const GUIDE_PATHS = Object.freeze({
    home: '../guide/index.html',
    protection: '../guide/pages/features.html#master-protection-lifecycle',
    filterLists: '../guide/pages/filter-lists.html#custom-filter-list-subscriptions',
    proxy: '../guide/pages/media-proxy-router.html',
    health: '../guide/pages/statistics.html#health-panel',
    stats: '../guide/pages/statistics.html#protection-intelligence',
    updates: '../guide/pages/install.html#updating-chroma',
    userScriptlets: '../guide/pages/advanced-user-scriptlets.html#setup-flow',
    zapper: '../guide/pages/features.html#element-zapper',
    requestLog: '../guide/pages/statistics.html#event-tracker'
  });

  function renderGuideLink(href, topic) {
    return `
      <a class="section-guide-link" href="${href}" target="_blank" rel="noopener" title="Open ${topic} guide" aria-label="Open ${topic} guide in a new tab">
        ${guideIcon}
        <span>Guide</span>
      </a>
    `;
  }

  function renderSkeletonLine(className = '') {
    return `<div class="skeleton-line${className ? ` ${className}` : ''}" aria-hidden="true"></div>`;
  }

  function renderInlineSkeleton(className = '') {
    return `<span class="skeleton-block${className ? ` ${className}` : ''}" aria-hidden="true"></span>`;
  }

  function renderSkeletonRows(count = 3, className = '') {
    return Array.from({ length: count }, (_, index) => `
      <div class="skeleton-row${className ? ` ${className}` : ''}" aria-hidden="true">
        <div class="skeleton-row__content">
          ${renderSkeletonLine(index % 2 ? 'skeleton-line--medium' : 'skeleton-line--long')}
          ${renderSkeletonLine(index % 2 ? 'skeleton-line--long' : 'skeleton-line--short')}
        </div>
        ${renderSkeletonLine('skeleton-line--pill')}
      </div>
    `).join('');
  }

  function renderSkeletonCards(count = 4, className = '') {
    return Array.from({ length: count }, (_, index) => `
      <div class="skeleton-card${className ? ` ${className}` : ''}" aria-hidden="true">
        ${renderSkeletonLine(index % 2 ? 'skeleton-line--medium' : 'skeleton-line--short')}
        ${renderSkeletonLine('skeleton-line--value')}
      </div>
    `).join('');
  }

  function renderSkeletonGrid(count = 4, className = '') {
    return `
      <div class="skeleton-grid${className ? ` ${className}` : ''}" aria-hidden="true">
        ${renderSkeletonCards(count)}
      </div>
    `;
  }

  function renderHealthSkeletonSection(titleWidthClass, metricCount, { wide = false } = {}) {
    return `
      <div class="health-section health-section--skeleton${wide ? ' health-section--wide' : ''}" aria-hidden="true">
        <div class="health-section__title">
          ${renderSkeletonLine(titleWidthClass)}
        </div>
        ${Array.from({ length: metricCount }, (_, index) => `
          <div class="health-metric health-skeleton-metric">
            ${renderSkeletonLine(index % 2 ? 'skeleton-line--medium' : 'skeleton-line--long')}
            ${renderSkeletonLine(index % 3 ? 'skeleton-line--short' : 'skeleton-line--medium')}
          </div>
        `).join('')}
      </div>
    `;
  }

  function renderHealthSkeleton() {
    return [
      renderHealthSkeletonSection('skeleton-line--short', 6),
      renderHealthSkeletonSection('skeleton-line--medium', 5),
      renderHealthSkeletonSection('skeleton-line--medium', 5),
      renderHealthSkeletonSection('skeleton-line--short', 3),
      renderHealthSkeletonSection('skeleton-line--medium', 2),
      renderHealthSkeletonSection('skeleton-line--short', 5),
      renderHealthSkeletonSection('skeleton-line--medium', 5),
      renderHealthSkeletonSection('skeleton-line--short', 3),
      renderHealthSkeletonSection('skeleton-line--short', 1, { wide: true })
    ].join('');
  }

  function renderSkeletonBars(count = 5) {
    return Array.from({ length: count }, (_, index) => `
      <div class="skeleton-row skeleton-row--timeline" aria-hidden="true">
        <div class="skeleton-row__content">
          ${renderSkeletonLine('skeleton-line--short')}
          <div class="skeleton-bar skeleton-bar--${(index % 5) + 1}"></div>
        </div>
        ${renderSkeletonLine('skeleton-line--tiny')}
      </div>
    `).join('');
  }

  function renderHeader({ settingsMode = false } = {}) {
    return `
      <header>
        <div class="pill-nav-inner">
          <img src="../icons/icon48.png" class="logo" alt="Logo" />
          <div class="title-group">
            <h1>Chroma Ad-Blocker</h1>
            <span>${settingsMode ? 'Settings' : 'Ad-Blocker & Annoyance Eliminator'}</span>
          </div>
          <div class="status-group">
            ${settingsMode ? '<label for="toggleEnabled" class="protection-status" id="protectionStatusText" aria-live="polite">Loading protection…</label>' : ''}
            <label class="switch header-switch">
              <input type="checkbox" id="toggleEnabled" checked aria-label="Enable Chroma protection" />
              <span class="slider"></span>
            </label>
            <div class="status-dot" id="statusDot"></div>
          </div>
        </div>
      </header>
    `;
  }

  function renderStats({ showSettingsIcon }) {
    const initialTotal = renderInlineSkeleton('stat-hero-skeleton stat-hero-skeleton--total');
    const initialBreakdown = renderInlineSkeleton('stat-hero-skeleton stat-hero-skeleton--breakdown');
    return `
      <div class="stats-container">
        <div class="stat-card" id="cardNetwork" aria-busy="true">
          <div class="stat-value" id="statProtectionEvents">${initialTotal}</div>
          <div class="stat-label" title="Approximate recorded activity, including scriptlet runs; not a count of unique ads.">Protection Events</div>
          <div class="stat-breakdown" id="statHeroBreakdown">
            <span>Network <strong id="statBreakdownNetwork">${initialBreakdown}</strong></span>
            <span>Cleanup <strong id="statBreakdownCleanup">${initialBreakdown}</strong></span>
            <span>Scriptlets <strong id="statBreakdownScriptlets">${initialBreakdown}</strong></span>
            <span title="Separate proxy activity; excluded from Protection Events.">Proxy <strong id="statBreakdownProxy">${initialBreakdown}</strong></span>
          </div>
          ${showSettingsIcon ? settingsIcon : ''}
        </div>
      </div>
    `;
  }

  function renderToggleRow({ inputId, rowId = '', rowClass = '', name, desc, badge = '', label = name }) {
    return `
      <div class="toggle-row${rowClass ? ` ${rowClass}` : ''}"${rowId ? ` id="${rowId}"` : ''}>
        <label class="toggle-info" for="${inputId}">
          <span class="name">${name}${badge}</span>
          <span class="desc" id="${inputId}Description">${desc}</span>
        </label>
        <label class="switch">
          <input type="checkbox" id="${inputId}" aria-label="${label}" aria-describedby="${inputId}Description" />
          <span class="slider"></span>
        </label>
      </div>
    `;
  }

  function renderZapperRow() {
    return `
      <div class="toggle-row zapper-action-row">
        <div class="toggle-info">
          <div class="name">Element Zapper</div>
          <div class="desc" id="zapperStatus">Pick one page element to hide</div>
        </div>
        <button class="reset-btn" id="zapElementBtn">Zap Element</button>
      </div>
    `;
  }

  function renderSiteQuickActions() {
    return `
      <div class="section-title">This Site</div>
      <div class="protection-list">
        ${renderZapperRow()}
        ${renderToggleRow({
          inputId: 'toggleFprWhitelist',
          rowId: 'rowFprWhitelist',
          rowClass: 'fpr-whitelist-row',
          name: 'Disable FPR on this site',
          desc: 'For sites broken by canvas/audio noise (bot checks, captchas)'
        })}
        ${renderToggleRow({
          inputId: 'toggleWhitelist',
          name: 'Whitelist this site',
          desc: 'Disable blocking on current domain'
        })}
      </div>
    `;
  }

  function renderSettingsNav() {
    const links = [
      ['#protectionSection', 'Protection'],
      ['#filterListsSection', 'Filter lists'],
      ['#proxySection', 'Proxy'],
      ['#healthSection', 'Health'],
      ['#statsSection', 'Statistics'],
      ['#updatesSection', 'Updates'],
      ['#userScriptletsSection', 'Scriptlets'],
      ['#zapperRulesSection', 'Zapper'],
      ['#requestLogSection', 'Request log'],
      ['#backupSection', 'Backup']
    ];

    return `
      <nav class="settings-nav" aria-label="Settings sections">
        ${links.map(([href, label]) => `<a class="settings-nav__link" href="${href}">${label}</a>`).join('')}
        <a class="settings-nav__guide" href="${GUIDE_PATHS.home}" target="_blank" rel="noopener" aria-label="Open Chroma user guide in a new tab">
          ${guideIcon}
          <span>Guide</span>
        </a>
      </nav>
    `;
  }

  function renderProtectionControls() {
    return `
      <div class="section-title section-title--with-guide" id="protectionSection">
        <h2 class="section-title-text">Protection</h2>
        ${renderGuideLink(GUIDE_PATHS.protection, 'Protection')}
      </div>
      <div id="protectionFeedback" class="settings-feedback" role="status" aria-live="polite"></div>
      <div class="protection-list protection-group">
        <h3 class="protection-group-title">Ad blocking</h3>
        ${renderToggleRow({
          inputId: 'toggleNetwork',
          name: 'Network blocking',
          badge: ' <span class="badge" title="Core filtering engine">Primary</span>',
          desc: 'Blocks known ad and tracker requests'
        })}
        ${renderToggleRow({
          inputId: 'toggleCosmetic',
          name: 'Cosmetic filtering',
          desc: 'Hides banners, sponsored content, and overlays'
        })}
        ${renderToggleRow({
          inputId: 'toggleWarnings',
          name: 'Hide ad-blocker warnings',
          desc: 'Hides “ad blocker detected” messages'
        })}
      </div>
      <div class="protection-list protection-group">
        <h3 class="protection-group-title">YouTube</h3>
        ${renderToggleRow({
          inputId: 'toggleStripping',
          name: 'YouTube ad blocking',
          desc: 'Removes ads from YouTube video data before playback'
        })}
        ${renderToggleRow({
          inputId: 'toggleAcceleration',
          name: 'YouTube ad acceleration',
          desc: 'Mutes and speeds up detected YouTube ads. Also adjusts blocking to reduce ad-blocker detection.'
        })}
        <div class="toggle-row speed-selector-row" id="speedSelectorRow">
          <div class="toggle-info">
            <div class="name speed-selector-title" id="accelerationSpeedLabel">Acceleration speed</div>
            <div class="desc" id="accelerationSpeedHelp">Enable YouTube ad acceleration to choose a speed.</div>
          </div>
          <div id="speedButtons" class="speed-buttons" role="group" aria-labelledby="accelerationSpeedLabel" aria-describedby="accelerationSpeedHelp">
            <button class="speed-btn" data-speed="4" aria-label="Set acceleration speed to 4x">&times;4</button>
            <button class="speed-btn" data-speed="8" aria-label="Set acceleration speed to 8x">&times;8</button>
            <button class="speed-btn" data-speed="12" aria-label="Set acceleration speed to 12x">&times;12</button>
            <button class="speed-btn" data-speed="16" aria-label="Set acceleration speed to 16x">&times;16</button>
          </div>
        </div>
        ${renderToggleRow({
          inputId: 'toggleShorts',
          name: 'Hide YouTube Shorts',
          desc: 'Hides Shorts shelves and sidebar tabs'
        })}
        ${renderToggleRow({
          inputId: 'toggleMerch',
          name: 'Hide YouTube merchandise',
          desc: 'Removes creator product carousels'
        })}
        ${renderToggleRow({
          inputId: 'toggleOffers',
          name: 'Hide YouTube movie and TV offers',
          desc: 'Removes movie/TV purchase offers'
        })}
      </div>
      <div class="protection-list protection-group">
        <h3 class="protection-group-title">Spotify</h3>
        ${renderToggleRow({
          inputId: 'toggleSpotifyAdBlocking',
          name: 'Spotify ad blocking',
          desc: 'Redirects known Spotify ad media to a brief silent clip'
        })}
      </div>
      <div class="protection-list protection-group">
        <h3 class="protection-group-title">Privacy</h3>
        ${renderToggleRow({
          inputId: 'toggleTrackingUrlCleanup',
          name: 'Tracking URL cleanup',
          desc: 'Removes known tracking parameters from page URLs'
        })}
        ${renderToggleRow({
          inputId: 'toggleFingerprintRandomization',
          rowClass: 'fpr-toggle-row',
          name: 'Fingerprint randomization',
          badge: '<span class="badge purple">May affect sites</span>',
          desc: 'Adds noise to browser signals used for tracking. May affect sign-in and bot checks.'
        })}
        ${renderToggleRow({
          inputId: 'toggleBrowserPrivacyHardening',
          name: 'Chrome privacy hardening',
          desc: 'Blocks third-party cookies and disables Chrome advertising features. See the guide for all browser changes.'
        })}
        ${renderToggleRow({
          inputId: 'toggleGeolocationProtection',
          name: 'Geolocation protection',
          desc: 'Blocks sites from accessing your real physical location'
        })}
        ${renderToggleRow({
          inputId: 'toggleDeAmpLinks',
          name: 'Open original pages instead of AMP',
          desc: 'Redirects supported AMP viewer pages to publisher URLs'
        })}
      </div>
      <div class="protection-list protection-group">
        <h3 class="protection-group-title">Advanced</h3>
        ${renderToggleRow({
          inputId: 'toggleQuietConsole',
          name: 'Quiet console',
          desc: 'Reduces ad-blocking messages in developer tools while protection is on. Reload open tabs after turning it off.'
        })}
      </div>
      <div class="protection-list protection-group">
        <h3 class="protection-group-title">Appearance</h3>
        ${renderToggleRow({
          inputId: 'toggleShowBlockedBadge',
          name: 'Blocked request badge',
          desc: 'Show the number of blocked requests per tab on Chroma’s toolbar icon.'
        })}
        ${renderToggleRow({
          inputId: 'toggleReduceMotion',
          name: 'Reduce motion',
          desc: 'Turn off animated borders, moving backgrounds, and smooth scrolling. Your system’s reduced-motion preference is also respected.'
        })}
        ${renderToggleRow({
          inputId: 'toggleAnimatedBorderGlow',
          name: 'Animated border glow',
          desc: 'Cycle the Chroma neon border glow around popup and settings panels. Automatically paused when Reduce motion is on.'
        })}
      </div>
    `;
  }

  function renderFilterListShell({ settingsMode = false } = {}) {
    return `
      <div class="section-title section-title--inline" id="filterListsSection">
        <h2 class="section-title-text">Filter lists</h2>
        <button id="addSubscriptionBtn" class="reset-btn compact-action-btn action-btn" type="button">
          ${plusIcon}<span>Add filter list</span>
        </button>
        ${renderGuideLink(GUIDE_PATHS.filterLists, 'Filter Lists')}
      </div>
      <div id="addSubscriptionForm" class="protection-list add-subscription-form is-hidden">
        <div class="add-subscription-grid">
          <label class="field-label" for="newSubName">Name (optional)</label>
          <input type="text" id="newSubName" class="chroma-input chroma-input--compact" />
          <label class="field-label" for="newSubUrl">Filter list URL</label>
          <input type="url" id="newSubUrl" class="chroma-input chroma-input--compact" placeholder="https://example.com/list.txt" aria-describedby="newSubError" />
          <div id="newSubError" class="form-error is-hidden" role="alert"></div>
          <div class="form-actions">
            <button id="newSubAddBtn" class="reset-btn form-submit-btn action-btn action-btn--primary">Add</button>
            <button id="newSubCancelBtn" class="reset-btn compact-action-btn action-btn" aria-label="Cancel adding filter list" type="button">Cancel</button>
          </div>
        </div>
      </div>
      <div id="subscriptionFeedback" class="settings-feedback" role="status" aria-live="polite"></div>
      <div class="protection-list" id="subscriptionList">
        ${settingsMode ? renderSkeletonRows(3, 'subscription-skeleton-row') : `
          <div class="toggle-row loading-row">
            <span class="loading-text">Loading subscriptions...</span>
          </div>
        `}
      </div>
    `;
  }

  function renderHealthPanelShell() {
    return `
      <div class="section-title section-title--spaced section-title--with-guide" id="healthSection">
        <h2 class="section-title-text">Health</h2>
        ${renderGuideLink(GUIDE_PATHS.health, 'Health')}
      </div>
      <div class="protection-list health-panel" id="healthPanel">
        <div class="health-header">
          <div class="toggle-info">
            <div class="name">Overall: <span id="healthOverallLabel" class="health-status health-status--disabled">Loading</span></div>
            <div class="desc" id="healthVersionText">Checking protection layers...</div>
          </div>
          <button class="reset-btn compact-action-btn action-btn" id="refreshHealthBtn" disabled>Refresh Health</button>
        </div>
        <div class="health-summary is-loading" id="healthSummary" aria-label="Health summary">
          <span class="health-summary-chip health-summary-chip--loading">Loading health...</span>
        </div>
        <details class="settings-detail health-detail">
          <summary class="settings-detail__summary">
            <span class="settings-detail__title">Diagnostic details</span>
            <span class="settings-detail__hint" aria-hidden="true"></span>
          </summary>
          <div class="health-grid is-loading" id="healthPanelBody">
            ${renderHealthSkeleton()}
          </div>
        </details>
      </div>
    `;
  }

  function renderUpdaterShell() {
    return `
      <div class="section-title section-title--spaced section-title--with-guide" id="updatesSection">
        <h2 class="section-title-text">Updates</h2>
        ${renderGuideLink(GUIDE_PATHS.updates, 'Updates')}
      </div>
      <div class="protection-list updater-panel" id="updaterPanel">
        <div class="updater-header">
          <div class="toggle-info updater-status-copy">
            <div class="name" id="updaterStatusTitle">Update Setup</div>
            <div class="desc" id="updaterStatusDesc">Choose the unpacked Chroma folder that contains manifest.json.</div>
          </div>
        </div>
        <div class="updater-step-list" aria-label="Updater setup steps">
          <div class="updater-step" id="updaterStepSupport">
            <span class="updater-step__dot updater-step__dot--pending" aria-hidden="true"></span>
            <span class="updater-step__label">Folder access available</span>
          </div>
          <div class="updater-step" id="updaterStepFolder">
            <span class="updater-step__dot updater-step__dot--pending" aria-hidden="true"></span>
            <span class="updater-step__label">Chroma folder verified</span>
          </div>
          <div class="updater-step" id="updaterStepRelease">
            <span class="updater-step__dot updater-step__dot--pending" aria-hidden="true"></span>
            <span class="updater-step__label">Release assets identified</span>
          </div>
          <div class="updater-step" id="updaterStepPackage">
            <span class="updater-step__dot updater-step__dot--pending" aria-hidden="true"></span>
            <span class="updater-step__label">Package ZIP inspected</span>
          </div>
          <div class="updater-step" id="updaterStepPlan">
            <span class="updater-step__dot updater-step__dot--pending" aria-hidden="true"></span>
            <span class="updater-step__label">Install plan built</span>
          </div>
          <div class="updater-step" id="updaterStepWrite">
            <span class="updater-step__dot updater-step__dot--pending" aria-hidden="true"></span>
            <span class="updater-step__label">Write probe passed</span>
          </div>
          <div class="updater-step" id="updaterStepInstall">
            <span class="updater-step__dot updater-step__dot--pending" aria-hidden="true"></span>
            <span class="updater-step__label">Update installed</span>
          </div>
        </div>
        <div class="updater-actions">
          <div class="updater-action-group updater-action-group--release">
            <div class="updater-action-group__label">Release</div>
            <div class="updater-action-buttons">
              <button class="reset-btn compact-action-btn action-btn" id="checkLatestReleaseBtn" type="button">Check Latest Release</button>
            </div>
          </div>
          <div class="updater-action-group updater-action-group--folder">
            <div class="updater-action-group__label">Folder</div>
            <div class="updater-action-buttons">
              <button class="reset-btn compact-action-btn action-btn" id="chooseInstallFolderBtn" type="button">Choose Chroma Folder</button>
              <button class="reset-btn compact-action-btn action-btn" id="chooseDifferentFolderBtn" type="button" hidden>Choose Different Folder</button>
            </div>
          </div>
          <div class="updater-action-group updater-action-group--install">
            <div class="updater-action-group__label">Update</div>
            <div class="updater-action-buttons">
              <button class="reset-btn compact-action-btn action-btn" id="prepareUpdateBtn" type="button">Prepare Update</button>
              <button class="reset-btn compact-action-btn action-btn action-btn--primary" id="installUpdateBtn" type="button" disabled>Install Update</button>
            </div>
          </div>
        </div>
        <details class="updater-advanced" id="updaterAdvancedSteps">
          <summary class="updater-advanced__summary">Manual step controls</summary>
          <div class="updater-advanced__buttons">
            <button class="reset-btn compact-action-btn action-btn" id="inspectPackageBtn" type="button">Inspect Package ZIP</button>
            <button class="reset-btn compact-action-btn action-btn" id="buildInstallPlanBtn" type="button">Build Install Plan</button>
            <button class="reset-btn compact-action-btn action-btn" id="runFolderProbeBtn" type="button" disabled>Run Write Probe</button>
          </div>
        </details>
        <div class="updater-plan" id="updaterPlanSummary" hidden>
          <div class="updater-plan__counts" aria-label="Install plan summary">
            <div class="updater-plan__count">
              <span class="updater-plan__number" id="updaterPlanAddCount">0</span>
              <span class="updater-plan__label">Add</span>
            </div>
            <div class="updater-plan__count">
              <span class="updater-plan__number" id="updaterPlanOverwriteCount">0</span>
              <span class="updater-plan__label">Overwrite</span>
            </div>
            <div class="updater-plan__count">
              <span class="updater-plan__number" id="updaterPlanRemoveCount">0</span>
              <span class="updater-plan__label">Remove</span>
            </div>
            <div class="updater-plan__count">
              <span class="updater-plan__number" id="updaterPlanIgnoreCount">0</span>
              <span class="updater-plan__label">Ignore</span>
            </div>
          </div>
          <div class="updater-plan__preview" id="updaterPlanPreview"></div>
        </div>
        <div class="updater-progress" id="updaterProgress" hidden>
          <div class="updater-progress__track">
            <div class="updater-progress__fill" id="updaterProgressFill"></div>
          </div>
          <div class="updater-progress__text" id="updaterProgressText">Waiting</div>
        </div>
        <div class="updater-result-row">
          <div class="desc updater-result" id="updaterResult" role="status" aria-live="polite"></div>
        </div>
      </div>
      <div class="updater-reload-overlay" id="updaterReloadOverlay" role="dialog" aria-modal="true" aria-labelledby="updaterReloadTitle" aria-describedby="updaterReloadDesc" aria-hidden="true" hidden>
        <div class="updater-reload-dialog">
          <div class="updater-reload-dialog__eyebrow">Update installed</div>
          <div class="updater-reload-dialog__title" id="updaterReloadTitle">Reload Chroma to finish</div>
          <div class="updater-reload-dialog__desc" id="updaterReloadDesc">The new files are in place. Reload Chroma before changing any other settings.</div>
          <button class="reset-btn compact-action-btn action-btn action-btn--primary updater-reload-dialog__button" id="reloadChromaBtn" type="button" hidden disabled>Reload Chroma</button>
        </div>
      </div>
    `;
  }

  function renderStatisticsShell() {
    return `
      <div class="section-title section-title--spaced section-title--with-guide" id="statsSection">
        <h2 class="section-title-text">Statistics</h2>
        ${renderGuideLink(GUIDE_PATHS.stats, 'Statistics')}
      </div>
      <div class="protection-list stats-panel" id="statisticsPanel">
        <div class="stats-panel-header">
          <div class="toggle-info">
            <div class="name">Statistics stored on this device</div>
            <div class="desc">All statistics are stored locally. Statistics keep full request URLs only in Debug Mode; the separate Request Log may keep them whenever available.</div>
            <div class="desc">Protection Events are approximate recorded activity, including scriptlet runs. Allow-rule matches and proxy activity are excluded. Network Actions include blocks and redirects; allow-rule matches are explicit rule matches, not all permitted traffic.</div>
          </div>
        </div>

        <div class="stats-card-grid is-loading" id="statisticsTopCards">
          ${renderSkeletonCards(8)}
        </div>

        <div class="stats-subsection">
          <div class="stats-subsection-title">Overview</div>
          <div class="desc">Date ranges use retained UTC daily history. Basic mode and timeline resets leave gaps. Totals persist until reset; capped site and rule tables can be incomplete.</div>
          <div class="stats-range-grid is-loading" id="statsRangeSummary">
            ${renderSkeletonCards(4)}
          </div>
        </div>

        <details class="settings-detail stats-detail">
          <summary class="settings-detail__summary">
            <span class="settings-detail__title">Activity detail</span>
            <span class="settings-detail__hint" aria-hidden="true"></span>
          </summary>

          <div class="stats-subsection">
            <div class="stats-subsection-title">Sites</div>
            <div class="stats-list is-loading" id="statsSitesList">
              ${renderSkeletonRows(4)}
            </div>
          </div>

          <div class="stats-subsection">
            <div class="stats-subsection-title">Rules</div>
            <div class="stats-list is-loading" id="statsRulesList">
              ${renderSkeletonRows(4)}
            </div>
          </div>

          <div class="stats-subsection">
            <div class="stats-subsection-title">Timeline</div>
            <div class="stats-timeline is-loading" id="statsTimelineList">
              ${renderSkeletonBars(5)}
            </div>
          </div>

          <div class="stats-subsection">
            <div class="stats-subsection-title">Events</div>
            <div class="stats-list is-loading" id="statsEventsList">
              ${renderSkeletonRows(4)}
            </div>
          </div>
        </details>

        <details class="settings-detail stats-detail">
          <summary class="settings-detail__summary">
            <span class="settings-detail__title">Privacy and exports</span>
            <span class="settings-detail__hint" aria-hidden="true"></span>
          </summary>

          <div class="stats-subsection stats-privacy">
            <div class="stats-subsection-title">Privacy</div>
            <div class="stats-controls-grid">
              <label class="form-field">
                <span class="field-label">Collection mode</span>
                <select id="statsModeSelect" class="chroma-input chroma-input--compact control-pending" disabled>
                  <option value="basic">Basic: totals only</option>
                  <option value="aggregated">Aggregated: domains and rule sources</option>
                  <option value="debug">Debug: include recent full URLs</option>
                </select>
              </label>
              <label class="form-field">
                <span class="field-label">Daily history retention</span>
                <select id="statsRetentionSelect" class="chroma-input chroma-input--compact control-pending" disabled>
                  <option value="30">30 days</option>
                  <option value="90">90 days</option>
                  <option value="180">180 days</option>
                  <option value="365">365 days</option>
                </select>
              </label>
            </div>
            <div class="stats-actions">
              <button class="reset-btn compact-action-btn action-btn action-btn--danger" id="resetAllStats">Reset all statistics</button>
              <button class="reset-btn compact-action-btn action-btn action-btn--danger" id="resetSiteStats">Reset statistics for all sites</button>
              <button class="reset-btn compact-action-btn action-btn action-btn--danger" id="resetRequestLogOnly">Clear request log</button>
              <button class="reset-btn compact-action-btn action-btn" id="exportStatsJson">Export statistics</button>
            </div>
            <div id="statsFeedback" class="settings-feedback" role="status" aria-live="polite"></div>
          </div>

        </details>
      </div>
    `;
  }

  function renderUserScriptletsShell() {
    return `
      <div class="section-title section-title--inline" id="userScriptletsSection">
        <h2 class="section-title-text">User scriptlets</h2>
        <div class="user-scriptlet-header-actions">
          <button id="addUserScriptletSourceBtn" class="reset-btn compact-action-btn action-btn" type="button">
            ${plusIcon}
            <span>Add resource URL</span>
          </button>
          <button id="addLocalUserScriptletBtn" class="reset-btn compact-action-btn action-btn" type="button">
            ${plusIcon}
            <span>Add local script</span>
          </button>
        </div>
        ${renderGuideLink(GUIDE_PATHS.userScriptlets, 'User Scriptlets')}
      </div>
      <div id="scriptletFeedback" class="settings-feedback" role="status" aria-live="polite"></div>
      <div class="protection-list user-scriptlet-panel is-loading" id="userScriptletPanel">
        <div class="user-scriptlet-warning">
          User scriptlet resources run code you choose through Chrome's User Scripts API. Add only resources you trust.
        </div>
        <div class="user-scriptlet-overview is-loading" id="userScriptletOverview" aria-label="User scriptlet summary">
          <div class="user-scriptlet-overview-card">
            <span class="user-scriptlet-overview-card__label">Sources</span>
            <span class="user-scriptlet-overview-card__value" id="userScriptletSourceCount">...</span>
          </div>
          <div class="user-scriptlet-overview-card">
            <span class="user-scriptlet-overview-card__label">Resources</span>
            <span class="user-scriptlet-overview-card__value" id="userScriptletResourceCount">...</span>
          </div>
          <div class="user-scriptlet-overview-card">
            <span class="user-scriptlet-overview-card__label">Rules</span>
            <span class="user-scriptlet-overview-card__value" id="userScriptletRuleCount">...</span>
          </div>
          <div class="user-scriptlet-overview-card">
            <span class="user-scriptlet-overview-card__label">Missing</span>
            <span class="user-scriptlet-overview-card__value" id="userScriptletMissingCount">...</span>
          </div>
        </div>
        <form id="addUserScriptletSourceForm" class="user-scriptlet-source-form is-hidden" novalidate>
          <div class="user-scriptlet-form-title" id="userScriptletFormTitle">Add resource URL</div>
          <div class="add-subscription-grid">
            <label class="field-label" id="newUserScriptletSourceNameLabel" for="newUserScriptletSourceName">Name (optional)</label>
            <input type="text" id="newUserScriptletSourceName" class="chroma-input chroma-input--compact" autocorrect="off" autocapitalize="none" spellcheck="false" />
            <div id="userScriptletUrlField" class="user-scriptlet-form-field">
              <label class="field-label" for="newUserScriptletSourceUrl">Resource URL</label>
              <input type="url" id="newUserScriptletSourceUrl" class="chroma-input chroma-input--compact" placeholder="https://example.com/scriptlet-resources.js" autocorrect="off" autocapitalize="none" spellcheck="false" aria-describedby="newUserScriptletSourceError" />
            </div>
            <div id="userScriptletCodeField" class="user-scriptlet-form-field is-hidden">
              <label class="field-label" for="newUserScriptletSourceCode">Scriptlet code</label>
              <textarea id="newUserScriptletSourceCode" class="chroma-input user-scriptlet-code-text" spellcheck="false" autocorrect="off" autocapitalize="none" placeholder="name.js text/javascript (() => { ... })();&#10;or plain JavaScript" aria-describedby="newUserScriptletSourceCodeHint newUserScriptletSourceError"></textarea>
              <div id="newUserScriptletSourceCodeHint" class="desc user-scriptlet-code-hint">Paste a uBO resource block or plain JavaScript. Plain JavaScript uses the Name field as its resource name and runs only when matched in the Rules editor below.</div>
            </div>
            <div id="newUserScriptletSourceError" class="form-error is-hidden" role="alert"></div>
            <div class="form-actions">
              <button id="newUserScriptletSourceAddBtn" class="reset-btn form-submit-btn action-btn action-btn--primary" type="submit">Add</button>
              <button id="newUserScriptletSourceCancelBtn" class="reset-btn compact-action-btn action-btn" aria-label="Cancel adding user scriptlet resource" type="button">Cancel</button>
            </div>
          </div>
        </form>
        <h3 class="user-scriptlet-subsection-title">Sources</h3>
        <div id="userScriptletSourceList" class="user-scriptlet-source-list">
          ${renderSkeletonRows(2, 'user-scriptlet-skeleton-row')}
        </div>
        <div class="user-scriptlet-available" id="userScriptletAvailableResources">
          <h3 class="user-scriptlet-subsection-title">Available resources</h3>
          <div class="user-scriptlet-chip-list is-loading" id="userScriptletAvailableResourceList">
            ${renderSkeletonLine('skeleton-line--long')}
          </div>
        </div>
        <details class="settings-detail user-scriptlet-rules-detail">
          <summary class="settings-detail__summary">
            <span class="settings-detail__title">Rules editor</span>
            <span class="settings-detail__hint" aria-hidden="true"></span>
          </summary>
          <div class="user-scriptlet-rules">
            <label class="field-label" for="userScriptletRulesText">Rules</label>
            <textarea id="userScriptletRulesText" class="chroma-input user-scriptlet-rules-text control-pending" spellcheck="false" readonly aria-busy="true" placeholder="example.com##+js(resource-name)&#10;another.example##+js(other-resource)"></textarea>
            <div class="user-scriptlet-rule-actions">
              <div id="userScriptletRulesStatus" class="desc user-scriptlet-rules-status" role="status" aria-live="polite">Loading rules...</div>
              <button id="saveUserScriptletRulesBtn" class="reset-btn compact-action-btn action-btn action-btn--primary control-pending" type="button" disabled>Save Rules</button>
            </div>
          </div>
        </details>
      </div>
    `;
  }

  function renderProxyShell({ settingsMode }) {
    return `
      <div class="section-title section-title--inline"${settingsMode ? ' id="proxySection"' : ''}>
        <h2 class="section-title-text">Proxy</h2>
        ${settingsMode ? `
          <button id="addProxyServerBtn" class="reset-btn compact-action-btn action-btn" type="button">
            ${plusIcon}<span>Add proxy</span>
          </button>
          ${renderGuideLink(GUIDE_PATHS.proxy, 'Media Proxy Router')}
        ` : ''}
      </div>
      <div id="proxyFeedback" class="settings-feedback" role="status" aria-live="polite"></div>
      <div id="proxyRouterContainer">
        ${settingsMode ? renderSkeletonRows(2, 'proxy-skeleton-row') : '<!-- Proxy entries will be injected here -->'}
      </div>
    `;
  }

  function renderLocalZapperShell() {
    return `
      <div class="section-title section-title--spaced section-title--with-guide" id="zapperRulesSection">
        <h2 class="section-title-text">Zapper rules</h2>
        ${renderGuideLink(GUIDE_PATHS.zapper, 'Element Zapper')}
      </div>
      <div class="protection-list zapper-rules-panel">
        <div id="zapperEmptyState" class="settings-empty-state" hidden>
          <p>No saved elements yet. Open Chroma’s popup on a website, choose “Zap Element,” and save an element to hide it on future visits.</p>
        </div>
        <div class="zapper-overview" id="zapperOverview" aria-label="Local zapper summary">
          <div class="zapper-overview-card">
            <span class="zapper-overview-card__label">Domains</span>
            <span class="zapper-overview-card__value" id="zapperDomainCount">0</span>
          </div>
          <div class="zapper-overview-card">
            <span class="zapper-overview-card__label">Rules</span>
            <span class="zapper-overview-card__value" id="zapperRuleCount">0</span>
          </div>
          <div class="zapper-overview-card">
            <span class="zapper-overview-card__label">Enabled</span>
            <span class="zapper-overview-card__value" id="zapperEnabledCount">0</span>
          </div>
          <div class="zapper-overview-card">
            <span class="zapper-overview-card__label">Paused</span>
            <span class="zapper-overview-card__value" id="zapperDisabledCount">0</span>
          </div>
        </div>
        <details class="settings-detail zapper-rules-detail">
          <summary class="settings-detail__summary">
            <span class="settings-detail__title">Saved selectors <span id="zapperRulesSummaryCount">0</span></span>
            <span class="settings-detail__hint" aria-hidden="true"></span>
          </summary>
          <div class="zapper-rule-list" id="localZapperRules">
            ${renderSkeletonRows(3, 'zapper-skeleton-row')}
          </div>
        </details>
      </div>
    `;
  }

  function renderRequestLogShell() {
    return `
      <div class="section-title section-title--spaced section-title--with-guide" id="requestLogSection">
        <h2 class="section-title-text">Request log</h2>
        ${renderGuideLink(GUIDE_PATHS.requestLog, 'Request Log')}
      </div>
      <div class="protection-list request-log-panel" id="requestLogPanel">
        <div class="request-log-summary" id="requestLogSummary" aria-label="Request log summary">
          <div class="request-log-summary-card">
            <span class="request-log-summary-card__label">Entries</span>
            <span class="request-log-summary-card__value" id="logEntryCount">0</span>
          </div>
          <div class="request-log-summary-card">
            <span class="request-log-summary-card__label">Types</span>
            <span class="request-log-summary-card__value" id="logTypeCount">0</span>
          </div>
          <div class="request-log-summary-card">
            <span class="request-log-summary-card__label">Latest</span>
            <span class="request-log-summary-card__value request-log-summary-card__value--small" id="logLatestTime">None</span>
          </div>
          <div class="request-log-summary-card">
            <span class="request-log-summary-card__label">State</span>
            <span class="request-log-summary-card__value request-log-summary-card__value--small" id="logStreamState">Live</span>
          </div>
        </div>
        <div class="log-header">
          <button class="log-disclosure" id="logToggleRow" type="button" aria-expanded="false" aria-controls="logEntries">
            <span class="toggle-info">
              <span class="name">Matched requests</span>
              <span class="desc" id="logHeaderDesc">Rules fired in this session</span>
            </span>
            <span class="log-toggle-btn" id="logToggleBtn" aria-hidden="true">&#x25bc;</span>
          </button>
          <div class="log-actions">
            <button class="reset-btn compact-action-btn action-btn log-freeze-btn" id="logFreezeBtn" title="Freeze request log" aria-label="Freeze request log" type="button">Freeze</button>
          </div>
        </div>
        <div class="log-entries" id="logEntries">
          <div class="log-empty">No entries yet.</div>
        </div>
      </div>
    `;
  }

  function renderBackupShell() {
    return `
      <div class="section-title section-title--spaced" id="backupSection">
        <h2 class="section-title-text">Backup and restore</h2>
      </div>
      <div class="protection-list settings-backup">
        <p class="desc">Export your settings to a file, or restore settings from a previous backup.</p>
        <div class="stats-actions">
          <button class="reset-btn compact-action-btn action-btn" id="exportConfigJson">Export settings</button>
          <button class="reset-btn compact-action-btn action-btn" id="importConfigJson">Import settings</button>
          <input type="file" id="importConfigFile" hidden accept="application/json,.json" aria-label="Settings backup file" />
        </div>
        <div class="desc settings-backup-status" id="settingsBackupStatus" role="status" aria-live="polite"></div>
      </div>
    `;
  }

  function renderFooter() {
    return `
      <footer>
        <div class="footer-right">
          <a href="https://github.com/Dabrogost/Chroma-Ad-Blocker" target="_blank" class="github-link" title="View Source on GitHub">
            ${githubIcon}
          </a>
          <span class="version" id="versionText"></span>
        </div>
      </footer>
    `;
  }

  function renderPageShell({ settingsMode = false } = {}) {
    const shell = document.getElementById('appShell');
    if (!shell) return;

    const content = `
      ${renderHeader({ settingsMode })}
      ${renderStats({ showSettingsIcon: !settingsMode })}
      ${settingsMode ? renderSettingsNav() : ''}
      ${settingsMode ? renderProtectionControls() : renderSiteQuickActions()}
      ${settingsMode ? renderFilterListShell({ settingsMode }) : ''}
      ${settingsMode ? renderProxyShell({ settingsMode }) : ''}
      ${settingsMode ? renderHealthPanelShell() : ''}
      ${settingsMode ? renderStatisticsShell() : ''}
      ${settingsMode ? renderUpdaterShell() : ''}
      ${settingsMode ? renderUserScriptletsShell() : ''}
      ${settingsMode ? renderLocalZapperShell() : ''}
      ${settingsMode ? renderRequestLogShell() : ''}
      ${settingsMode ? renderBackupShell() : ''}
      ${renderFooter()}
    `;

    shell.innerHTML = settingsMode ? `<div class="main-container">${content}</div>` : content;
  }

  return {
    renderHeader,
    renderStats,
    renderSettingsNav,
    renderSiteQuickActions,
    renderStatisticsShell,
    renderUpdaterShell,
    renderProtectionControls,
    renderHealthPanelShell,
    renderFilterListShell,
    renderUserScriptletsShell,
    renderProxyShell,
    renderLocalZapperShell,
    renderRequestLogShell,
    renderFooter,
    renderBackupShell,
    renderPageShell
  };
})();

globalThis.ChromaComponents = ChromaComponents;
