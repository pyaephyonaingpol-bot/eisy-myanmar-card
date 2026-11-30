/* Eisy Myanmar — Dashboard logic (requires auth.js) */
const CARD_CACHE_KEY = (window.Eisy && window.Eisy.storageKeys && window.Eisy.storageKeys.USER_CARDS) || 'eisy_user_cards';

const Dashboard = {
  pollTimer: null,
  cardsPollTimer: null,
  /** Local 3DS re-read while the card is open (webhook-stored codes). */
  PAGO_3DS_POLL_MS: 5000,
  /** Keep polling while the card detail stays open (covers long checkout waits). */
  PAGO_3DS_POLL_LIMIT_MS: 300000,
  /** Every N local polls, also ask the API to scan Pagocards for OTP fields. */
  PAGO_3DS_PROVIDER_EVERY: 6,
  /** Bumped on card mutations so in-flight GET /cards cannot overwrite fresher state. */
  _cardsEpoch: 0,
  currentCard: null,
  allCards: [],
  activeCardIndex: 0,
  cardPricing: null,
  walletMmk: null,
  walletUsdt: null,
  usdtAddresses: null,
  withdrawalFees: null,
  walletUsdtLocked: null,
  /** Mirrors AppNav.currentPage — updated on every routed view change. */
  _activePage: null,
  /** Hash route to restore after login (e.g. #p2p). */
  _savedRouteHash: null,

  /* ── Client fetch freshness / in-flight dedupe ── */
  _fetchMeta: {},
  _inflight: {},
  FETCH_TTL_MS: {
    wallet: 15000,
    deposits: 25000,
    usdtWallet: 15000,
    pricing: 300000,
    withdrawalFees: 300000,
    paymentMethods: 300000,
    cards: 20000,
    transactions: 45000,
    reloads: 25000,
    p2p: 20000,
    kyc: 60000,
  },

  _markFetched(key) {
    this._fetchMeta[key] = Date.now();
  },

  _isFresh(key, ttlMs) {
    const at = this._fetchMeta[key];
    if (!at) return false;
    return (Date.now() - at) < (ttlMs ?? this.FETCH_TTL_MS[key] ?? 20000);
  },

  _withInflight(key, fn, { force = false } = {}) {
    if (!force && this._inflight[key]) return this._inflight[key];
    const generation = (this._inflightGen = (this._inflightGen || 0) + 1);
    const pending = Promise.resolve()
      .then(fn)
      .finally(() => {
        if (this._inflight[key] === pending) delete this._inflight[key];
      });
    // Prevent unhandledrejection when callers fire-and-forget (still rejects for await).
    pending.catch((err) => {
      console.warn(`[Dashboard] inflight:${key}`, err?.code || err?.message || err);
    });
    pending._generation = generation;
    this._inflight[key] = pending;
    return pending;
  },

  invalidateFetch(...keys) {
    for (const key of keys) {
      delete this._fetchMeta[key];
      // Do not delete in-flight promises mid-request — that orphans hang recovery.
      // Force refresh starts a new request via _withInflight(..., { force: true }).
    }
  },

  p2pApi() {
    return window.EisyServices?.p2p || null;
  },

  refreshP2pWalletState() {
    this.invalidateFetch('wallet', 'usdtWallet');
    this._usdtWalletCache = null;
    this.loadWallet({ force: true });
    if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
      this.loadUsdtWalletPage(true);
    }
  },

  formatWithdrawBalanceHint() {
    const available = Number(this.walletUsdt ?? 0);
    const locked = Number(this.walletUsdtLocked ?? 0);
    let text = `Available: $${available.toFixed(2)} USDT`;
    if (locked > 0.001) text += ` · Locked: $${locked.toFixed(2)} USDT`;
    return text;
  },

  /** Dashboard document. A truthy portal keeps the hub gateway from replacing home. */
  getPortal() {
    if (window.__EISY_PORTAL__ === 'instant') return 'instant';
    const pathName = String(window.location.pathname || '/').replace(/\/+$/, '') || '/';
    if (
      pathName === '/'
      || pathName === '/instant'
      || pathName === '/auth/callback'
      || pathName.endsWith('/instant.html')
      || pathName === '/hub'
      || pathName === '/dashboard'
    ) return 'instant';
    return 'instant';
  },

  portalHref(portal) {
    if (portal === 'instant') return '/';
    return '/hub';
  },

  rememberPortal(portal) {
    try {
      if (portal === 'instant') localStorage.setItem('eisy_last_portal', portal);
    } catch (_) { /* ignore */ }
  },

  readLastPortal() {
    try {
      return localStorage.getItem('eisy_last_portal') === 'instant' ? 'instant' : null;
    } catch (_) {
      return null;
    }
  },

  /**
   * Keep the full dashboard. Never swap / or login into the hub chooser.
   */
  applyPortalIsolation() {
    const portal = this.getPortal() || 'instant';
    this._portal = portal;
    document.documentElement.setAttribute('data-eisy-portal', portal);
    this.rememberPortal(portal);

    this.renderPortalHeaderNav();
    this.syncCardsApplyCtas();

    const brandTitle = document.querySelector('.sidebar-brand-title');
    if (brandTitle) brandTitle.textContent = 'Eisymyanmar';
    document.title = 'Eisymyanmar';
    $('portalHubChooser')?.remove();

    return portal;
  },

  /**
   * Hub (/) gateway redirects into the Instant wallet.
   */
  applyHubGateway() {
    const home = document.querySelector('.app-page[data-page="home"]');
    if (home) {
      [...home.children].forEach((child) => {
        if (child.id === 'portalHubChooser') return;
        child.remove();
      });
      home.classList.add('is-active', 'portal-hub-home');
    }
    // Remove legacy inline service panel if an older bundle left one behind.
    $('portalHubServicePanel')?.remove();

    document.querySelectorAll('.app-page[data-page]:not([data-page="home"])').forEach((el) => {
      el.remove();
    });

    document.querySelectorAll('.sidebar-nav .nav-item[data-page]').forEach((el) => {
      el.remove();
    });

    document.querySelectorAll('[data-page-title]:not([data-page-title="home"])').forEach((el) => {
      el.remove();
    });

    const brandTitle = document.querySelector('.sidebar-brand-title');
    if (brandTitle) brandTitle.textContent = 'Eisymyanmar';
    const brandSub = document.querySelector('.sidebar-brand-sub');
    if (brandSub) brandSub.textContent = 'TRON Wallet';

    const heading = document.querySelector('.header .page-heading');
    if (heading) {
      heading.textContent = 'TRON Wallet';
      heading.removeAttribute('data-i18n');
    }
    const subtitle = document.querySelector('.header .subtitle');
    if (subtitle) {
      subtitle.textContent = 'Send USDT (TRC20) to your TRON HD deposit address.';
      subtitle.removeAttribute('data-i18n');
    }
    document.title = 'Eisymyanmar';
  },

  isHubGateway() {
    return false;
  },

  renderPortalHeaderNav() {
    const header = $('portalNavHeader');
    if (!header) return;
    header.innerHTML = '';
    header.setAttribute('aria-label', 'Dashboard');
  },

  syncCardsApplyCtas() {
    const instantCta = document.querySelector('[data-portal-cta="instant"]');
    const portal = this._portal || this.getPortal();
    if (instantCta) {
      instantCta.setAttribute('href', portal === 'instant' ? '#instant-card' : '/');
    }
  },

  getHubServiceCategories() {
    return [];
  },

  renderPortalHubChooser() {
    if (this.getPortal()) return;
    const home = document.querySelector('.app-page[data-page="home"]');
    if (!home) return;
    let box = $('portalHubChooser');
    if (!box) {
      box = document.createElement('section');
      box.id = 'portalHubChooser';
      box.className = 'panel portal-hub-chooser';
      home.appendChild(box);
    }
    const cats = this.getHubServiceCategories();
    const catCards = cats.map((c) => `
        <button type="button" class="portal-hub-card" data-hub-service="${c.id}" data-hub-slug="${c.slug}">
          <strong data-i18n="${c.titleKey}">${c.title}</strong>
          <span data-i18n="${c.descKey}">${c.desc}</span>
          <em class="portal-hub-fee-chip" data-i18n="hub_processing_fee_chip">+$1.00 fee</em>
        </button>`).join('');
    box.innerHTML = `
      <h2 data-i18n="portal_hub_heading">TRON Wallet</h2>
      <p class="hint" data-i18n="portal_hub_hint">Send USDT (TRC20) to your personal TRON HD deposit address.</p>
      <div class="portal-hub-grid">
        ${catCards}
      </div>`;
    if (typeof I18n !== 'undefined' && I18n.apply) I18n.apply(box);
    this.bindPortalHubChooser(box);
    this.ensureHubServiceModal();
  },

  bindPortalHubChooser(box) {
    if (!box || box.dataset.hubBound === '1') return;
    box.dataset.hubBound = '1';
    box.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-hub-service]');
      if (!btn) return;
      e.preventDefault();
      this.openHubServiceCategory(btn.getAttribute('data-hub-service'));
    });
  },

  ensureHubServiceModal() {
    let modal = $('hubServiceModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'hubServiceModal';
    modal.className = 'modal hub-service-modal hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'hubServiceModalTitle');
    modal.innerHTML = `
      <div class="modal-box modal-box-wide hub-service-modal-box" role="document">
        <div class="modal-header-row hub-service-modal-header">
          <h3 id="hubServiceModalTitle" data-i18n="hub_service_loading">Loading services…</h3>
          <button type="button" id="btnHubServiceModalClose" class="proof-lightbox-close" data-i18n-aria="btn_close" aria-label="Close" style="position:static">×</button>
        </div>
        <p class="hint hub-service-modal-fee" data-i18n="hub_processing_fee_notice">A flat $1.00 USD processing fee is added to every purchase.</p>
        <div id="hubServiceToolbar" class="hub-service-toolbar"></div>
        <div id="hubServiceProductList" class="hub-service-product-list" tabindex="0">
          <p class="hint">Loading…</p>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const close = () => this.closeHubServiceModal();
    modal.querySelector('#btnHubServiceModalClose')?.addEventListener('click', close);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });
    if (!this._hubModalEscBound) {
      this._hubModalEscBound = true;
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const pinOpen = $('pinUnlockModal') && !$('pinUnlockModal').classList.contains('hidden');
        const setupOpen = $('pinSetupModal') && !$('pinSetupModal').classList.contains('hidden');
        if (pinOpen) {
          e.preventDefault();
          this.closePinUnlockModal();
          return;
        }
        if (setupOpen) return;
        const open = $('hubServiceModal');
        if (open && !open.classList.contains('hidden')) {
          e.preventDefault();
          this.closeHubServiceModal();
        }
      });
    }
    return modal;
  },

  closeHubServiceModal() {
    const modal = $('hubServiceModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal._hubState = null;
    document.body.classList.remove('hub-service-modal-open');
    const list = modal.querySelector('#hubServiceProductList');
    const toolbar = modal.querySelector('#hubServiceToolbar');
    if (list) list.innerHTML = '';
    if (toolbar) toolbar.innerHTML = '';
    const title = modal.querySelector('#hubServiceModalTitle');
    if (title) {
      title.textContent = 'Loading services…';
      title.setAttribute('data-i18n', 'hub_service_loading');
    }
  },

  async openHubServiceCategory() {
    return;
    const modal = this.ensureHubServiceModal();
    if (!modal) return;
    modal._hubState = {
      categoryId,
      platform: '__all__',
      subcategory: '__all__',
      search: '',
      number: '',
      country: '',
    };
    const title = modal.querySelector('#hubServiceModalTitle');
    if (title) {
      title.textContent = 'Loading services…';
      title.setAttribute('data-i18n', 'hub_service_loading');
    }
    const toolbar = modal.querySelector('#hubServiceToolbar');
    if (toolbar) toolbar.innerHTML = '';
    const list = modal.querySelector('#hubServiceProductList');
    if (list) list.innerHTML = '<p class="hint">Loading…</p>';
    modal.classList.remove('hidden');
    document.body.classList.add('hub-service-modal-open');
    if (typeof I18n !== 'undefined' && I18n.apply) I18n.apply(modal);
    modal.querySelector('#btnHubServiceModalClose')?.focus?.();
    await this.reloadHubServiceCatalog(modal);
  },

  hubServiceQuery(state = {}, { eager = false } = {}) {
    const params = new URLSearchParams();
    // Eager full-catalog loads omit platform/subcategory/search so one response
    // can be filtered locally for every chip click.
    if (!eager) {
      if (state.platform && state.platform !== '__all__') params.set('platform', state.platform);
      if (state.subcategory && state.subcategory !== '__all__') params.set('subcategory', state.subcategory);
      if (state.search) params.set('search', state.search);
    }
    if (state.country) params.set('country', state.country);
    if (state.number) params.set('number', state.number);
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  },

  filterHubCatalogLocally(full, state = {}) {
    if (!full || typeof full !== 'object') return full;
    const ALL = '__all__';
    const platform = state.platform || ALL;
    const subcategory = state.subcategory || ALL;
    const search = String(state.search || '').trim().toLowerCase();
    let products = Array.isArray(full.products) ? full.products.slice() : [];

    if (platform !== ALL) {
      products = products.filter((p) => (
        String(p.platform_key || '') === String(platform)
        || String(p.platform || '').toLowerCase() === String(platform).toLowerCase()
      ));
    }

    const subMap = new Map();
    for (const p of products) {
      const key = p.subcategory_key || ALL;
      if (key === ALL) continue;
      if (!subMap.has(key)) {
        subMap.set(key, { key, name: p.subcategory || key, platform_key: platform, count: 0 });
      }
      subMap.get(key).count += 1;
    }
    const subcategories = [
      { key: ALL, name: 'All types', platform_key: platform, count: products.length },
      ...[...subMap.values()].sort((a, b) => String(a.name).localeCompare(String(b.name))),
    ];

    if (subcategory !== ALL) {
      products = products.filter((p) => String(p.subcategory_key || ALL) === String(subcategory));
    }
    if (search) {
      products = products.filter((p) => (
        String(p.name || '').toLowerCase().includes(search)
        || String(p.description || '').toLowerCase().includes(search)
        || String(p.platform || '').toLowerCase().includes(search)
        || String(p.subcategory || '').toLowerCase().includes(search)
      ));
    }

    return {
      ...full,
      products,
      platforms: Array.isArray(full.platforms) ? full.platforms : [],
      subcategories,
      filters: {
        ...(full.filters || {}),
        platform,
        subcategory,
        search: state.search || null,
        country: state.country || null,
        number: state.number || null,
      },
      count: Array.isArray(full.products) ? full.products.length : products.length,
    };
  },

  async reloadHubServiceCatalog(panel, { force = false } = {}) {
    if (!panel?._hubState?.categoryId) return;
    const state = panel._hubState;
    const { categoryId } = state;
    const list = panel.querySelector('#hubServiceProductList');
    const needsUpstream = force
      || Boolean(state.number)
      || Boolean(state.country && ['sim_topup', 'esim', 'gift_cards'].includes(categoryId));

    // Reuse eagerly loaded catalog for platform / type / search dropdown filters.
    if (!needsUpstream && panel._hubFullCatalog && panel._hubFullCatalogCategory === categoryId) {
      this.renderHubServiceCatalog(
        panel,
        this.filterHubCatalogLocally(panel._hubFullCatalog, state)
      );
      return;
    }

    return;
    try {
      const eager = !needsUpstream;
      const qs = this.hubServiceQuery(state, { eager });
      const data = null;
      void qs;
      if (eager) {
        panel._hubFullCatalog = data;
        panel._hubFullCatalogCategory = categoryId;
        this.renderHubServiceCatalog(panel, this.filterHubCatalogLocally(data, state));
      } else {
        panel._hubFullCatalog = null;
        panel._hubFullCatalogCategory = null;
        this.renderHubServiceCatalog(panel, data);
      }
    } catch (err) {
      if (list) {
        list.innerHTML = `<p class="hint err">${this.escapeHtml?.(err.message) || err.message || 'Failed to load products'}</p>`;
      }
      this.toast?.(err.message || 'Failed to load category', 'error');
    }
  },

  renderHubFilterSelectOptions(items, {
    selectedKey,
    allLabel,
  } = {}) {
    const rows = Array.isArray(items) ? items : [];
    if (!rows.length) {
      return `<option value="__all__">${this.escapeHtml?.(allLabel || 'All') || allLabel || 'All'}</option>`;
    }
    return rows.map((item) => {
      const key = item.key || '__all__';
      const selected = String(key) === String(selectedKey || '__all__') ? ' selected' : '';
      const count = item.count != null ? ` (${item.count})` : '';
      const label = key === '__all__' ? (allLabel || item.name || 'All') : (item.name || key);
      return `<option value="${this.escapeAttr?.(key) || key}"${selected}>${this.escapeHtml?.(label) || label}${count}</option>`;
    }).join('');
  },

  renderHubServiceCatalog(panel, data) {
    const category = data.category || {};
    const products = Array.isArray(data.products) ? data.products : [];
    const platforms = Array.isArray(data.platforms) ? data.platforms : [];
    const subcategories = Array.isArray(data.subcategories) ? data.subcategories : [];
    const filters = data.filters || {};
    const fee = Number(data.processing_fee_usd ?? 1);
    const state = panel._hubState || { categoryId: category.id };
    state.platform = filters.platform || state.platform || '__all__';
    state.subcategory = filters.subcategory || state.subcategory || '__all__';
    panel._hubState = state;

    const title = panel.querySelector('#hubServiceModalTitle') || panel.querySelector('h3') || panel.querySelector('h2');
    if (title) {
      title.textContent = category.title || 'Services';
      title.removeAttribute('data-i18n');
    }

    const toolbar = panel.querySelector('#hubServiceToolbar');
    if (toolbar) {
      const required = Array.isArray(data.requires_input) ? data.requires_input : [];
      const needsCountry = category.id === 'sim_topup'
        || category.id === 'esim'
        || category.id === 'gift_cards'
        || required.includes('country');
      const needsNumber = category.id === 'sim_topup' || required.includes('number');
      const needsApply = needsCountry || needsNumber;
      const countryPlaceholder = category.id === 'gift_cards' || category.id === 'esim' ? 'US' : 'MM';
      const totalCount = data.count != null ? Number(data.count) : null;
      const shownCount = products.length;
      const expectedTotal = data.expected_total != null ? Number(data.expected_total) : null;
      const sourceLabel = data.source === 'live'
        ? 'Live catalog'
        : (data.source === 'live-disk' ? 'Cached live catalog' : 'Catalog');
      let countHint = '';
      if (totalCount != null) {
        countHint = shownCount !== totalCount
          ? ` · ${shownCount} shown · ${totalCount} total`
          : ` · ${totalCount} services`;
      } else if (shownCount) {
        countHint = ` · ${shownCount} services`;
      }
      if (
        expectedTotal
        && totalCount != null
        && totalCount < expectedTotal
        && (data.source === 'fallback' || data.sync_incomplete)
      ) {
        countHint += ` · expected ~${expectedTotal}`;
      }
      toolbar.innerHTML = `
        <div class="hub-filter-selects">
          <label class="field hub-filter-select">
            <span class="hint" data-i18n="hub_filter_platform">Platform</span>
            <select id="hubPlatformSelect" aria-label="Platform">
              ${this.renderHubFilterSelectOptions(platforms, {
                selectedKey: state.platform,
                allLabel: 'All platforms',
              })}
            </select>
          </label>
          <label class="field hub-filter-select">
            <span class="hint" data-i18n="hub_filter_subcategory">Type</span>
            <select id="hubSubcategorySelect" aria-label="Type">
              ${this.renderHubFilterSelectOptions(subcategories, {
                selectedKey: state.subcategory,
                allLabel: 'All types',
              })}
            </select>
          </label>
        </div>
        <div class="hub-filter-search-row">
          <label class="field hub-filter-search">
            <span class="hint" data-i18n="hub_filter_search">Search services</span>
            <input type="search" id="hubServiceSearch" value="${this.escapeAttr?.(state.search || '') || ''}"
              placeholder="Name, platform, type…" />
          </label>
          ${needsCountry ? `
          <label class="field">
            <span class="hint" data-i18n="hub_filter_country">Country ISO</span>
            <input type="text" id="hubServiceCountry" maxlength="8"
              value="${this.escapeAttr?.(state.country || '') || ''}" placeholder="${countryPlaceholder}" />
          </label>` : ''}
          ${needsNumber ? `
          <label class="field">
            <span class="hint" data-i18n="hub_filter_number">Phone number</span>
            <input type="tel" id="hubServiceNumber"
              value="${this.escapeAttr?.(state.number || '') || ''}" placeholder="09…" />
          </label>` : ''}
          ${needsApply ? `
          <button type="button" class="btn btn-secondary btn-sm" id="btnHubServiceRefresh" data-i18n="hub_filter_apply">Apply</button>
          ` : ''}
        </div>
        <div class="hub-catalog-meta">
          <span class="portal-hub-fee-chip" data-i18n="hub_processing_fee_chip">+$1.00 fee</span>
          <span class="hint">${sourceLabel}${countHint}</span>
        </div>
        ${data.message ? `<p class="hint hub-catalog-message">${this.escapeHtml?.(data.message) || data.message}</p>` : ''}`;
      if (typeof I18n !== 'undefined' && I18n.apply) I18n.apply(toolbar);

      const platformSelect = toolbar.querySelector('#hubPlatformSelect');
      platformSelect?.addEventListener('change', () => {
        state.platform = platformSelect.value || '__all__';
        state.subcategory = '__all__';
        // Country-named platforms (eSIM / gifts) also drive the country filter.
        if (needsCountry && state.platform && state.platform !== '__all__') {
          const optLabel = platformSelect.selectedOptions?.[0]?.textContent || '';
          const cleanName = optLabel.replace(/\s*\(\d+\)\s*$/, '').trim();
          if (/^[A-Za-z]{2}$/.test(state.platform)) {
            state.country = state.platform.toUpperCase();
          } else if (cleanName && cleanName.length <= 32) {
            state.country = cleanName;
          }
          // Country change needs a fresh upstream catalog.
          panel._hubFullCatalog = null;
        }
        this.reloadHubServiceCatalog(panel);
      });
      toolbar.querySelector('#hubSubcategorySelect')?.addEventListener('change', (e) => {
        state.subcategory = e.target.value || '__all__';
        this.reloadHubServiceCatalog(panel);
      });
      const searchInput = toolbar.querySelector('#hubServiceSearch');
      let searchTimer = null;
      searchInput?.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.search = searchInput.value.trim();
          this.reloadHubServiceCatalog(panel);
        }, 350);
      });
      toolbar.querySelector('#btnHubServiceRefresh')?.addEventListener('click', () => {
        state.country = toolbar.querySelector('#hubServiceCountry')?.value?.trim() || '';
        state.number = toolbar.querySelector('#hubServiceNumber')?.value?.trim() || '';
        state.search = searchInput?.value?.trim() || '';
        panel._hubFullCatalog = null;
        this.reloadHubServiceCatalog(panel, { force: true });
      });
    }

    const list = panel.querySelector('#hubServiceProductList');
    if (!list) return;
    if (!products.length) {
      list.innerHTML = `<p class="hint" data-i18n="hub_service_empty">No services match these filters.</p>`;
      if (typeof I18n !== 'undefined' && I18n.apply) I18n.apply(list);
      return;
    }
    list.innerHTML = products.map((p) => {
      const total = Number(p.total_charge_usd ?? (Number(p.price_usd) + fee));
      const platformLabel = p.platform_name || p.platform || '';
      const typeLabel = p.subcategory_name || p.country_name || p.subcategory || '';
      const metaBits = [platformLabel, typeLabel].filter(Boolean).join(' · ');
      const productTitle = p.name || [platformLabel, typeLabel].filter(Boolean).join(' · ') || p.product_id;
      const pricingNote = p.pricing_model === 'per_1000' ? ' / 1K' : '';
      const optionBits = Array.isArray(p.options) && p.options.length
        ? p.options
        : [
          Number.isFinite(Number(p.min_quantity)) && Number(p.min_quantity) > 1
            ? `Min ${Number(p.min_quantity).toLocaleString()}`
            : null,
          Number.isFinite(Number(p.max_quantity)) && Number(p.max_quantity) > 0
            ? `Max ${Number(p.max_quantity).toLocaleString()}`
            : null,
          p.refill ? 'Refill' : null,
          p.cancel ? 'Cancel' : null,
          p.pricing_model === 'per_1000' ? 'Per 1K' : null,
        ].filter(Boolean);
      const optionsHtml = optionBits.length
        ? `<div class="hub-service-options">${optionBits.map((opt) => (
          `<span class="hub-service-option">${this.escapeHtml?.(String(opt)) || opt}</span>`
        )).join('')}</div>`
        : '';
      return `
      <article class="hub-service-product" data-product-id="${this.escapeAttr?.(p.product_id) || p.product_id}">
        <div class="hub-service-product-main">
          <strong>${this.escapeHtml?.(productTitle) || productTitle}</strong>
          ${metaBits ? `<div class="hub-service-meta">${this.escapeHtml?.(metaBits) || metaBits}</div>` : ''}
          ${optionsHtml}
          <p class="hint">${this.escapeHtml?.(p.description || '') || ''}</p>
          <div class="hub-service-price-stack">
            <div class="pricing-row"><span>Product${pricingNote}</span><strong>$${Number(p.price_usd).toFixed(2)}</strong></div>
            <div class="pricing-row"><span>+ Processing Fee</span><strong>$${fee.toFixed(2)}</strong></div>
            <div class="pricing-row hub-service-total-row"><span>Total</span><strong>$${total.toFixed(2)} USDT</strong></div>
          </div>
        </div>
        <div class="hub-service-product-actions">
          ${category.id === 'social_media' ? `
          <label class="field">
            <span class="hint" data-i18n="hub_service_link">Target link</span>
            <input type="url" class="hub-service-link" placeholder="https://…" />
          </label>` : `
          <label class="field">
            <span class="hint">Recipient email (optional)</span>
            <input type="email" class="hub-service-email" placeholder="you@example.com" />
          </label>`}
          <button type="button" class="btn btn-primary btn-sm" data-hub-buy
            data-category="${this.escapeAttr?.(category.id) || category.id}"
            data-product="${this.escapeAttr?.(p.product_id) || p.product_id}"
            data-price="${Number(p.price_usd)}">
            Buy · $${total.toFixed(2)}
          </button>
        </div>
      </article>`;
    }).join('');

    list.querySelectorAll('[data-hub-buy]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const card = btn.closest('.hub-service-product');
        const email = card?.querySelector('.hub-service-email')?.value?.trim() || '';
        const link = card?.querySelector('.hub-service-link')?.value?.trim() || '';
        this.purchaseHubServiceProduct({
          categoryId: btn.getAttribute('data-category'),
          productId: btn.getAttribute('data-product'),
          productPriceUsd: Number(btn.getAttribute('data-price')) || undefined,
          recipientEmail: email,
          link,
          triggerBtn: btn,
        });
      });
    });
    // Keep the modal product list scrolled to the top after filter reloads.
    list.scrollTop = 0;
  },

  requestHubPurchaseUnlock(purchaseArgs = {}) {
    this.queueSensitiveAction(() => this.purchaseHubServiceProduct({
      ...purchaseArgs,
      _skipUnlockGate: true,
    }));
    this.openPinUnlockModal({
      reason: 'purchase',
      title: (typeof t === 'function' ? t('pin_unlock_purchase_title') : null) || 'Confirm purchase',
      message: (typeof t === 'function' ? t('pin_unlock_purchase_hint') : null)
        || 'Enter your 6-digit PIN or use biometrics to authorize this purchase.',
    });
  },

  async purchaseHubServiceProduct({
    categoryId,
    productId,
    productPriceUsd,
    recipientEmail,
    link,
    triggerBtn,
    _skipUnlockGate = false,
  } = {}) {
    return;
    if (!Auth.isLoggedIn?.()) {
      this.toast?.('Sign in to purchase', 'error');
      this.showHubSignIn();
      return;
    }

    // Always show PIN/biometric confirm as a secure modal before charging.
    if (!_skipUnlockGate) {
      this.requestHubPurchaseUnlock({
        categoryId,
        productId,
        productPriceUsd,
        recipientEmail,
        link,
        triggerBtn,
      });
      return;
    }

    const prev = triggerBtn?.textContent;
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'Purchasing…';
    }
    try {
      const data = { message: 'Service purchases are unavailable', quote: null };
      void categoryId;
      void productId;
      void productPriceUsd;
      void recipientEmail;
      void link;
      this.toast?.(data.message || 'Purchase completed', 'ok');
      if (data.quote) {
        this.toast?.(
          `Total $${Number(data.quote.total_charge_usd).toFixed(2)} (includes $${Number(data.processing_fee_usd || 1).toFixed(2)} fee)`,
          'ok'
        );
      }
      this.loadWallet?.({ force: true });
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
        this.requestHubPurchaseUnlock({
          categoryId,
          productId,
          productPriceUsd,
          recipientEmail,
          link,
          triggerBtn,
        });
        return;
      }
      this.toast?.(err.message || 'Purchase failed', 'error');
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = prev || 'Buy';
      }
    }
  },

  portalDefaultPage() {
    return 'home';
  },

  init() {
    console.log('[Dashboard] init');
    Auth.startIdleWatch?.();
    if (!this._sessionEndBound) {
      this._sessionEndBound = true;
      window.addEventListener('eisy:session-end', () => {
        this._navInitialized = false;
        history.replaceState(null, '', window.location.pathname + window.location.search);
        this.refreshAuthUI();
      });
    }
    const finishBoot = () => {
      try {
        Auth.initLoginPanel();
        this.refreshAuthUI();
      } catch (err) {
        console.warn('[Dashboard] finishBoot:', err.message);
      }
      this.markAppReady();
    };
    const boot = async () => {
      if (this.isGoogleOAuthCallback()) {
        await this.handleGoogleOAuthCallback();
        // Paint logged-in UI immediately — do not fall through to a login screen.
        finishBoot();
        return;
      }
      // Paint immediately from cached session; revalidate in the background.
      if (Auth.sessionToken) {
        finishBoot();
        await Auth.restoreSession()
          .then(() => this.refreshAuthUI())
          .catch((err) => console.warn('[Dashboard] session restore:', err.message));
        return;
      }
      await Auth.restoreSession().catch((err) => console.warn('[Dashboard] session restore:', err.message));
    };
    try {
      this.applyPortalIsolation();
      this.bindI18n();
      this.clearStaleDepositDrafts();
      this.bindAuthForms();
    } catch (err) {
      console.error('[Dashboard] auth bind failed:', err);
    }
    // Start the Google callback before later form binds. /auth/callback serves
    // the hub document, and a missing hub form must not skip the PKCE exchange.
    boot()
      .catch((err) => console.warn('[Dashboard] boot:', err.message))
      .finally(() => {
        if (!document.documentElement.classList.contains('app-ready')) finishBoot();
      });
    try {
      this.bindChangePasswordForm();
      this.bindProfileForm();
      this.bindPagoCardUi();
    this.bindDashboardForms();
      this.initSupabase().catch((err) => console.warn('[Dashboard] Supabase init:', err.message));
      this.bindCardCopyButtons();
      this.bindCardSelector();
      this.bindCardDetailModal();
      this.bindSellUsdtMmkModal();
      this.bindCardsAutoRefresh();
      this.bindProofLightbox();
      this.bindReloadCard();
      this.bindWithdrawUsdt();
      this.bindUserPayUi();
      this.bindWithdrawMmk();
      this.bindUsdtWalletPage();
    } catch (err) {
      console.error('[Dashboard] init failed:', err);
      this.endHydration();
      if (!document.documentElement.classList.contains('app-ready')) this.markAppReady();
    }
  },

  isGoogleOAuthCallback() {
    const path = String(window.location.pathname || '').replace(/\/+$/, '') || '/';
    if (path === '/auth/callback') return true;
    // Also catch Site URL / redirect mismatches that land on / with ?code=
    try {
      const params = new URLSearchParams(window.location.search || '');
      return Boolean(params.get('code') || params.get('error') || params.get('error_description'));
    } catch (_) {
      return false;
    }
  },

  async handleGoogleOAuthCallback() {
    const splashHint = document.querySelector('#appBootSplash .boot-splash-hint');
    if (splashHint) splashHint.textContent = 'Signing in with Google…';
    try {
      const data = await Auth.completeGoogleOAuth();
      this.log('Signed in with Google', 'ok');
      // Clean OAuth params from the URL without a full reload — after session is set
      // so refreshAuthUI (via finishBoot) sees Auth.isLoggedIn().
      const portal = this.readLastPortal();
      const cleanPath = portal === 'instant' || !portal ? '/' : `/${portal}`;
      history.replaceState(null, '', cleanPath);
      // Ensure auth gate flips to dashboard before any deferred UI.
      this.refreshAuthUI();
      if (data?.needs_pin_setup || data?.has_pin === false || !data?.user?.has_pin) {
        // Defer until dashboard chrome is visible.
        setTimeout(() => {
          this.openPinSetupModal();
          this.toast('Welcome — set your 6-digit security PIN to continue', 'ok');
        }, 0);
      }
    } catch (err) {
      console.error('[Dashboard] Google OAuth callback failed:', err);
      this.toast(err.message || 'Google Sign-In failed', 'error');
      history.replaceState(null, '', '/');
      throw err;
    }
  },

  markAppReady() {
    document.documentElement.classList.add('app-ready');
    const splash = $('appBootSplash');
    if (splash) {
      splash.hidden = true;
      splash.setAttribute('aria-busy', 'false');
    }
  },

  setHydrating(on) {
    document.documentElement.classList.toggle('app-hydrating', Boolean(on));
  },

  setPageLoading(page, on) {
    const panel = document.querySelector(`.app-page[data-page="${page}"]`);
    if (!panel) return;
    panel.classList.toggle('is-page-loading', Boolean(on));
    panel.setAttribute('aria-busy', on ? 'true' : 'false');
  },

  beginHydration() {
    this._hydrationToken = (this._hydrationToken || 0) + 1;
    this._hydrating = true;
    this.setHydrating(true);
    return this._hydrationToken;
  },

  endHydration(token) {
    if (token != null && token !== this._hydrationToken) return;
    this._hydrating = false;
    this.setHydrating(false);
  },

  getActivePage() {
    if (typeof AppNav !== 'undefined' && AppNav.currentPage) return AppNav.currentPage;
    return this._activePage || this.portalDefaultPage();
  },

  /**
   * Keep sidebar, hash target, header title, and .app-page.is-active in sync.
   * Guards against stale "cards" (or other) panels staying visible after #p2p.
   */
  reconcileAppPageView(page) {
    if (!page) return;
    this._activePage = page;
    const shell = $('userAppShell');
    if (!shell) return;

    shell.querySelectorAll('.app-page[data-page]').forEach((panel) => {
      panel.classList.toggle('is-active', panel.dataset.page === page);
    });
    shell.querySelectorAll('.sidebar-nav [data-page]').forEach((btn) => {
      const active = btn.dataset.page === page;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-current', active ? 'page' : 'false');
    });

    if (typeof AppNav !== 'undefined') AppNav.currentPage = page;

    const titleEl = shell.querySelector(`[data-page-title="${page}"]`);
    const heading = shell.querySelector('.header .page-heading');
    if (titleEl && heading) {
      const key = titleEl.getAttribute('data-i18n');
      heading.textContent = (key && typeof I18n !== 'undefined') ? I18n.t(key) : titleEl.textContent.trim();
      if (key) heading.setAttribute('data-i18n', key);
      else heading.removeAttribute('data-i18n');
    }
  },

  /** Apply #hash route when logged in (e.g. deep link or post-login restore). */
  syncRouteFromHash(opts = {}) {
    if (typeof AppNav === 'undefined') return;
    const page = AppNav.pageFromHash?.();
    if (!page) return;
    const exists = document.querySelector(`#userAppShell .app-page[data-page="${page}"]`);
    if (!exists) return;
    if (AppNav.currentPage === page && !opts.force) return;
    AppNav.navigate(page, { pushHash: false, forceReload: Boolean(opts.force) });
  },

  initNavigationIfNeeded() {
    if (this._navInitialized || typeof AppNav === 'undefined') return;
    const shell = $('userAppShell');
    if (!shell) return;

    AppNav.init({
      root: shell,
      navSelector: '.sidebar-nav [data-page]',
      pageSelector: '.app-page[data-page]',
      defaultPage: this.portalDefaultPage(),
      onChange: (page, opts = {}) => this.onPageChange(page, opts),
    });

    document.querySelectorAll('[data-goto]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.goto;
        if (!target || typeof AppNav === 'undefined') return;
        const opts = { pushHash: true };
        if (btn.dataset.depositTab) opts.depositTab = btn.dataset.depositTab;
        if (btn.dataset.p2pTab) opts.p2pTab = btn.dataset.p2pTab;
        AppNav.navigate(target, opts);
      });
    });

    if (!this._usdtTopUpBound) {
      this._usdtTopUpBound = true;
      document.addEventListener('click', (e) => {
        if (!e.target.closest('[data-open-usdt-topup]')) return;
        e.preventDefault();
        this.openUsdtTopUpModal();
      });
    }

    this._navInitialized = true;
  },

  openPinSetupModal() {
    const modal = $('pinSetupModal');
    modal?.classList.remove('hidden');
    this.closePinUnlockModal({ clearPending: false });
    if ($('pinSetupError')) $('pinSetupError').textContent = '';
    requestAnimationFrame(() => {
      $('setupPin')?.focus();
    });
  },

  queueSensitiveAction(action) {
    this._pendingSensitiveAction = typeof action === 'function' ? action : null;
  },

  clearPendingSensitiveAction() {
    this._pendingSensitiveAction = null;
  },

  async runPendingSensitiveAction() {
    const action = this._pendingSensitiveAction;
    this._pendingSensitiveAction = null;
    if (typeof action !== 'function') return;
    try {
      await action();
    } catch (err) {
      this.toast?.(err.message || 'Action failed', 'error');
    }
  },

  restorePinUnlockCopy() {
    const title = $('pinUnlockModalTitle');
    const hint = $('pinUnlockHint');
    if (title) {
      title.textContent = (typeof t === 'function' ? t('pin_unlock_title') : null)
        || 'Unlock Sensitive Access';
      title.setAttribute('data-i18n', 'pin_unlock_title');
    }
    if (hint) {
      hint.textContent = (typeof t === 'function' ? t('pin_unlock_hint') : null)
        || 'Enter your 6-digit PIN to view balance, card details, and make deposits.';
      hint.setAttribute('data-i18n', 'pin_unlock_hint');
    }
  },

  closePinUnlockModal({ clearPending = true } = {}) {
    const modal = $('pinUnlockModal');
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('is-secure-prompt');
    modal.dataset.pinReason = '';
    if ($('pinUnlockError')) $('pinUnlockError').textContent = '';
    if ($('unlockPin')) $('unlockPin').value = '';
    this.restorePinUnlockCopy();
    if (clearPending) this.clearPendingSensitiveAction();
  },

  openPinUnlockModal(opts = {}) {
    // Never cover the post-registration PIN setup form with the unlock modal.
    if (!Auth.user?.has_pin) {
      this.openPinSetupModal();
      return;
    }
    $('pinSetupModal')?.classList.add('hidden');
    const modal = $('pinUnlockModal');
    if (!modal) return;

    const reason = opts.reason || 'unlock';
    modal.dataset.pinReason = reason;
    modal.classList.toggle('is-secure-prompt', reason === 'purchase');

    const title = $('pinUnlockModalTitle');
    const hint = $('pinUnlockHint');
    if (reason === 'purchase') {
      if (title) {
        title.textContent = opts.title
          || (typeof t === 'function' ? t('pin_unlock_purchase_title') : null)
          || 'Confirm purchase';
        title.removeAttribute('data-i18n');
      }
      if (hint) {
        hint.textContent = opts.message
          || (typeof t === 'function' ? t('pin_unlock_purchase_hint') : null)
          || 'Enter your 6-digit PIN or use biometrics to authorize this purchase.';
        hint.removeAttribute('data-i18n');
      }
    } else {
      this.restorePinUnlockCopy();
      if (typeof I18n !== 'undefined' && I18n.apply) I18n.apply(modal);
    }

    const bioBtn = $('pinUnlockBioBtn');
    if (bioBtn) {
      const canBio = typeof Auth.canUseBiometricLogin === 'function' && Auth.canUseBiometricLogin();
      bioBtn.classList.toggle('hidden', !canBio);
    }

    if ($('pinUnlockError')) $('pinUnlockError').textContent = '';
    if (!modal.dataset.backdropBound) {
      modal.dataset.backdropBound = '1';
      modal.addEventListener('click', (e) => {
        if (e.target === modal) this.closePinUnlockModal();
      });
    }
    modal.classList.remove('hidden');
    requestAnimationFrame(() => {
      $('unlockPin')?.focus();
    });
  },

  bindI18n() {
    const refresh = () => this.onLanguageChange();
    document.addEventListener('eisy:langchange', refresh);
    if (typeof I18n !== 'undefined') I18n.onChange(refresh);
  },

  onLanguageChange() {
    if (typeof I18n !== 'undefined') I18n.apply(document);
    if (typeof AppNav !== 'undefined' && AppNav.currentPage) {
      const titleEl = document.querySelector(`[data-page-title="${AppNav.currentPage}"]`);
      const heading = document.querySelector('.page-heading');
      if (titleEl && heading) {
        const key = titleEl.getAttribute('data-i18n');
        if (key) heading.textContent = t(key);
      }
    }
    this.updateCardWalletHint();
    this.updateReloadWalletHint();
    this.updateCardPricingBreakdown();
    this.updateHomeRateSummary();
    if (this.isHubGateway()) this.syncHubAccountMenu(Auth.isLoggedIn());
    if (Auth.user) {
      // Re-render from cache; only fetch when stale.
      this.loadAllCards({ preserveSelection: true, silent: true, forceRefresh: false });
      this.loadDepositHistory({ force: false });
      this.loadReloadHistory({ force: false });
    }
  },

  async initSupabase() {
    if (typeof window.SupabaseBridge === 'undefined') {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (!window.SupabaseBridge) return;
    await window.SupabaseBridge.init();
    if (Auth.isLoggedIn() && Auth.user?.id) {
      this.bindSupabaseUserRealtime();
    }
  },

  applySupabaseWalletRow(row) {
    const data = window.SupabaseBridge?.walletToApiShape?.(row);
    if (!data) return false;
    this.renderWalletBalances(data);
    this.walletUsdt = data.balance_usdt;
    this.walletUsdtLocked = data.balance_usdt_locked || 0;
    // Keep USDT wallet page in sync when a Supabase edit arrives.
    if (this._usdtWalletCache) {
      this._usdtWalletCache = {
        ...this._usdtWalletCache,
        balance_usdt: data.balance_usdt,
        balance_usdt_locked: data.balance_usdt_locked,
        balance_usdt_total: data.balance_usdt_total,
        balance_formatted: data.usdt_formatted,
        locked_formatted: data.locked_formatted,
        total_formatted: data.total_formatted,
        source: 'supabase',
      };
      if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
        this.renderUsdtWalletPage(this._usdtWalletCache);
      }
    } else if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
      this.syncUsdtWalletBalancesFromPayload(data);
    }
    return true;
  },

  bindSupabaseUserRealtime() {
    // Realtime replication is optional. Balance freshness comes from API
    // re-queries (/api/user/wallet). Keep deposit/card listeners only.
    if (!window.SupabaseBridge?.isReady() || !Auth.user?.id) return;
    window.SupabaseBridge.unsubscribeAll();
    window.SupabaseBridge.subscribeUser(Auth.user.id, {
      onDeposits: () => {
        this.loadDepositHistory();
      },
      onReloads: () => {
        this.loadReloadHistory();
        this.loadAllCards({ preserveSelection: true, silent: true, forceRefresh: true });
      },
      onCards: () => {
        this.loadAllCards({ preserveSelection: true, silent: true, forceRefresh: true });
      },
    });
  },

  onPageChange(page, opts = {}) {
    const force = Boolean(opts.forceReload);
    const prevPage = this._activePage;
    this.reconcileAppPageView(page);
    this.setPageLoading(page, true);
    try {
      if (page === 'deposits') {
        this.loadDepositHistory({ force });
        this.loadDepositPaymentMethods().catch(() => {});
        this.populateReloadCardSelect();
        if (opts.depositTab === 'usdt') this.openUsdtTopUpModal();
      }
      if (page === 'usdt-wallet') this.loadUsdtWalletPage(force);
      if (page === 'rates') {
        this.renderRatesPage();
        this.loadWithdrawalFees({ force: true }).catch(() => {});
        this.loadCardPricing({ force: true }).catch(() => {});
      }
      if (page !== 'p2p') this.closeKycGateModal();
      if (page === 'p2p') {
        if (opts.p2pTab) this.switchP2pTab(opts.p2pTab);
        this.loadP2pPage({ force: force || prevPage !== 'p2p' });
        this.promptP2pKycGate();
      }
      if (page === 'settings') {
        this.loadSupportThreads();
        this.loadKycStatusUI();
        this.updateChangePasswordUI();
      }
      if (page === 'profile') {
        this.updateProfileFormUI();
        this.loadWallet({ force: false });
      }
      if (page === 'cards') {
        this.prefillPagoCardRequest();
        this.loadAllCards({ forceRefresh: force, silent: false, reconcilePago: true });
      }
      if (page === 'instant-card') {
        this.enterInstantCardPage({ force });
      }
      if (page === 'home') {
        this.updateHomeRateSummary();
        // Bootstrap already loads wallet/deposits — skip duplicate home fetches while hydrating.
        if (!this._hydrating || force) {
          this.loadDepositHistory({ force });
          this.loadWallet({ force });
        }
      }
    } finally {
      // Keep skeleton briefly so navigation feels instant even if data is cached.
      clearTimeout(this._pageLoadingTimer);
      this._pageLoadingTimer = setTimeout(() => this.setPageLoading(page, false), 180);
    }
  },

  bindProofLightbox() {
    $('proofLightboxClose')?.addEventListener('click', () => this.closeProofLightbox());
    $('proofLightbox')?.querySelector('.proof-lightbox-backdrop')
      ?.addEventListener('click', () => this.closeProofLightbox());
  },

  bindCardsAutoRefresh() {
    document.addEventListener('visibilitychange', () => {
      if (
        document.visibilityState === 'visible'
        && Auth.isLoggedIn()
        && !Auth.needsPinUnlock()
      ) {
        clearTimeout(this._visibilityRefreshTimer);
        this._visibilityRefreshTimer = setTimeout(() => {
          if (document.visibilityState !== 'visible') return;
          const hasPending = (this.allCards || []).some((c) => this.isCardPending(c));
          if (hasPending || !this._isFresh('cards')) {
            this.loadAllCards({ preserveSelection: true, silent: true });
          }
          // Re-check balances only when stale (avoid hammering on every tab focus).
          if (!this._isFresh('wallet')) this.loadWallet();
          if (
            typeof AppNav !== 'undefined'
            && AppNav.currentPage === 'usdt-wallet'
            && !this._isFresh('usdtWallet')
          ) {
            this.loadUsdtWalletPage(false);
          }
        }, 400);
      }
    });

    const schedulePoll = () => {
      const cards = this.allCards || [];
      const hasPending = cards.some((c) => this.isCardPending(c));
      const onCardsPage = typeof AppNav !== 'undefined' && AppNav.currentPage === 'cards';
      // Poll only while pending, or while viewing cards with an empty list.
      if (!hasPending && !(onCardsPage && !cards.length)) {
        if (this.cardsPollTimer) {
          clearInterval(this.cardsPollTimer);
          this.cardsPollTimer = null;
          this._cardsPollIntervalMs = null;
        }
        return;
      }
      const intervalMs = hasPending ? 15000 : 30000;
      if (this.cardsPollTimer && this._cardsPollIntervalMs === intervalMs) return;
      if (this.cardsPollTimer) clearInterval(this.cardsPollTimer);
      this._cardsPollIntervalMs = intervalMs;
      this.cardsPollTimer = setInterval(() => {
        if (window.EisyScroll?.isScrolling?.()) return;
        if (
          document.visibilityState === 'visible'
          && Auth.isLoggedIn()
          && !Auth.needsPinUnlock()
        ) {
          this.loadAllCards({ preserveSelection: true, silent: true });
        }
      }, intervalMs);
    };

    this._scheduleCardsPoll = schedulePoll;
    schedulePoll();
  },

  cardsSignature(cards) {
    return (cards || []).map((c) => [
      c.id,
      this.resolveCardStatus(c),
      c.last4 || '',
      c.card_number || '',
      c.card_holder_name || '',
      c.exp_date || '',
      c.cvv || '',
      c.balance_usd ?? c.balance_display_usd ?? '',
      c.pago_card_id || '',
      c.label || '',
      c.status_reason || '',
    ].join(':')).join('|');
  },

  saveCardsCache(cards) {
    if (!Auth.user?.id || !Array.isArray(cards)) return;
    try {
      localStorage.setItem(CARD_CACHE_KEY, JSON.stringify({
        userId: Auth.user.id,
        updatedAt: Date.now(),
        cards,
      }));
    } catch (_) {}
  },

  loadCardsCache() {
    try {
      const raw = JSON.parse(localStorage.getItem(CARD_CACHE_KEY) || 'null');
      if (!raw || raw.userId !== Auth.user?.id || !Array.isArray(raw.cards)) return null;
      return raw.cards;
    } catch {
      return null;
    }
  },

  clearCardsCache() {
    try { localStorage.removeItem(CARD_CACHE_KEY); } catch (_) {}
  },

  /**
   * Apply a cards API payload to local state + localStorage, invalidate TTL,
   * and optionally select a specific card. Returns the selected card (if any).
   */
  applyCardsPayload(data, { selectCardId = null, markFresh = true, renderList = true } = {}) {
    if (!data || !Array.isArray(data.cards)) return null;
    this._cardsEpoch = (this._cardsEpoch || 0) + 1;
    this.invalidateFetch('cards');
    let cards = this.filterVisibleCards(data.cards);
    if (data.card?.id) {
      const id = Number(data.card.id);
      cards = cards.map((item) => (
        Number(item.id) === id ? { ...item, ...data.card } : item
      ));
    }
    this.allCards = cards;
    this.saveCardsCache(this.allCards);

    let selected = null;
    if (selectCardId != null) {
      const idx = this.allCards.findIndex((c) => Number(c.id) === Number(selectCardId));
      if (idx >= 0) {
        this.activeCardIndex = idx;
        selected = this.allCards[idx];
      }
    }
    if (!selected && data.card && this.allCards.some((c) => Number(c.id) === Number(data.card.id))) {
      const idx = this.allCards.findIndex((c) => Number(c.id) === Number(data.card.id));
      this.activeCardIndex = idx >= 0 ? idx : this.activeCardIndex;
      selected = this.allCards[this.activeCardIndex] || data.card;
    }
    if (!selected && typeof data.active_index === 'number' && this.allCards[data.active_index]) {
      this.activeCardIndex = data.active_index;
      selected = this.allCards[data.active_index];
    }
    if (this.activeCardIndex >= this.allCards.length) this.activeCardIndex = 0;
    if (!selected && this.allCards.length) selected = this.allCards[this.activeCardIndex];

    if (markFresh) this._markFetched('cards');
    if (renderList) {
      this.renderPagoCardList();
      try {
        if (this.allCards.length) {
          this.renderCardSelector();
          this.renderActiveCard(this.allCards[this.activeCardIndex]);
          this.populateReloadCardSelect();
        }
      } catch (err) {
        console.warn('[Dashboard] card chrome refresh skipped:', err.message);
      }
    }
    if (this._scheduleCardsPoll) this._scheduleCardsPoll();
    return selected;
  },

  upsertPagoCardInList(card) {
    if (!card?.id) return card;
    const id = Number(card.id);
    let found = false;
    this.allCards = (this.allCards || []).map((item) => {
      if (Number(item.id) !== id) return item;
      found = true;
      return { ...item, ...card };
    });
    if (!found) this.allCards = [...(this.allCards || []), card];
    this.saveCardsCache(this.allCards);
    return card;
  },

  isTrustedPagoPanUrl(url) {
    const s = String(url || '').trim();
    if (!s.startsWith('https://')) return false;
    try {
      const host = new URL(s).hostname.toLowerCase();
      if (host === 'cards.cardapi.vip') return true;
      if (host.endsWith('.pagocards.com') || host === 'pagocards.com') return true;
      if (host.endsWith('.cardapi.vip')) return true;
      return false;
    } catch {
      return false;
    }
  },

  /** After create/top-up/remove: apply payload then force a server re-fetch. */
  async refreshCardsAfterMutation(data, { selectCardId = null } = {}) {
    let selected = null;
    if (data && Array.isArray(data.cards)) {
      selected = this.applyCardsPayload(data, {
        selectCardId,
        markFresh: false,
      });
    } else {
      this._cardsEpoch = (this._cardsEpoch || 0) + 1;
      this.invalidateFetch('cards');
    }
    this.invalidateFetch('cards', 'wallet', 'usdtWallet');
    try {
      await this.loadAllCards({
        forceRefresh: true,
        preserveSelection: true,
        silent: true,
      });
    } catch (err) {
      console.warn('[Dashboard] post-mutation cards refresh failed:', err.message);
    }
    this.loadWallet({ force: true });
    if (selectCardId != null) {
      const again = (this.allCards || []).find((c) => Number(c.id) === Number(selectCardId));
      return again || selected;
    }
    return selected || (this.allCards || [])[this.activeCardIndex] || null;
  },

  resolveCardStatus(card) {
    if (!card) return 'unknown';
    const status = String(card.status || '').toLowerCase();
    const num = String(card.card_number || '').trim();
    if (status === 'pending' || num.startsWith('PENDING-')) return 'pending';
    if (status === 'cancelled' || status === 'expired') return 'terminated';
    if (['active', 'suspended', 'frozen', 'terminated'].includes(status)) return status;
    return status || 'unknown';
  },

  normalizeCard(card) {
    if (!card) return card;
    const status = this.resolveCardStatus(card);
    return { ...card, status };
  },

  isCardPending(card) {
    return this.resolveCardStatus(card) === 'pending';
  },

  isCardActive(card) {
    return this.resolveCardStatus(card) === 'active';
  },

  isCardSuspended(card) {
    return this.resolveCardStatus(card) === 'suspended';
  },

  isCardFrozen(card) {
    return this.resolveCardStatus(card) === 'frozen';
  },

  isCardTerminated(card) {
    return this.resolveCardStatus(card) === 'terminated';
  },

  isCardVisibleInUserList(card) {
    if (!card) return false;
    if (this.isCardTerminated(card)) return false;
    let metadata = card.metadata;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch (_) { metadata = {}; }
    }
    if (metadata?.removed_by_user) return false;
    return true;
  },

  filterVisibleCards(cards) {
    return (cards || [])
      .map((c) => this.normalizeCard(c))
      .filter((c) => this.isCardVisibleInUserList(c));
  },

  isCardRestricted(card) {
    const s = this.resolveCardStatus(card);
    return s === 'suspended' || s === 'frozen';
  },

  cardStatusPillClass(card) {
    const s = this.resolveCardStatus(card);
    const map = {
      pending: 'pending',
      active: 'active',
      suspended: 'suspended',
      frozen: 'frozen',
      terminated: 'terminated',
    };
    return map[s] || '';
  },

  cardStatusAlertMessage(card) {
    if (this.isCardSuspended(card)) {
      return 'This card is currently suspended. Please contact support or check back later.';
    }
    if (this.isCardFrozen(card) && card.freeze_reason === 'monthly_fee') {
      return this.i18nText(
        'pago_monthly_fee_frozen',
        'This card is frozen because the $2.00 monthly fee could not be taken from the card balance. Top up the card before using it again.'
      );
    }
    if (this.isCardFrozen(card)) {
      return 'This card is frozen due to a security or compliance review. Please contact support or check back later.';
    }
    if (this.isCardTerminated(card)) {
      return 'This card has been permanently terminated and can no longer be used.';
    }
    return '';
  },

  applyCachedCardsIfAvailable() {
    const cached = this.loadCardsCache();
    if (!cached?.length) return false;
    this.allCards = this.filterVisibleCards(cached);
    if (!this.allCards.length) {
      this.clearCardsCache();
      return false;
    }
    if (this.activeCardIndex >= this.allCards.length) this.activeCardIndex = 0;
    this.renderCardSelector();
    if (this.allCards.length) this.selectCard(this.activeCardIndex);
    return true;
  },

  toast(message, type = 'ok', otpCode = null) {
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (window.EisyPush?.show && (otpCode || (type !== 'error' && hidden))) {
      const title = otpCode
        ? this.i18nText('push_3ds_title', '3DS verification code')
        : this.i18nText('push_app_title', 'Eisy Myanmar');
      const body = otpCode ? `${message}: ${otpCode}` : String(message || '');
      window.EisyPush.show({
        title,
        body,
        url: otpCode ? '/#cards' : '/',
        tag: otpCode ? 'eisy-3ds' : 'eisy',
      }).catch(() => {});
    }
    if (window.EisyComponents?.toast?.showToast) {
      return window.EisyComponents.toast.showToast(message, type, otpCode);
    }
    const el = $('authToast');
    if (!el) return;
    window.EisyComponents?.toast?.syncToastViewportInsets?.();
    if (otpCode) {
      el.className = 'auth-toast otp';
      el.innerHTML = `${message}<span class="toast-otp-code">${otpCode}</span><small>Auto-filled in OTP field</small>`;
    } else {
      el.className = `auth-toast ${type === 'error' ? 'err' : 'ok'}`;
      el.textContent = message;
    }
    el.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => el.classList.add('hidden'), otpCode ? 20000 : 6000);
  },

  copyToast(message = 'Copied to clipboard!') {
    if (window.EisyComponents?.toast?.showCopyToast) {
      return window.EisyComponents.toast.showCopyToast(message);
    }
    const el = $('copyToast');
    if (!el) return;
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(this._copyToastTimer);
    this._copyToastTimer = setTimeout(() => el.classList.add('hidden'), 2200);
  },

  formatMmk(amount) {
    const n = Number(amount) || 0;
    return `Ks ${Math.round(n).toLocaleString()} MMK`;
  },

  formatUsdt(amount) {
    const n = Number(amount) || 0;
    return `$ ${n.toFixed(2)} USDT`;
  },

  applySessionUserToUI(user = Auth.user) {
    const profile = user || {};
    const displayName = profile.name || profile.email || profile.phone || '—';
    if ($('headerUser')) $('headerUser').textContent = displayName;
    if ($('headerEmail')) $('headerEmail').textContent = profile.email || '—';
    if ($('sumName')) $('sumName').textContent = profile.name || '—';
    if ($('sumEmail')) $('sumEmail').textContent = profile.email || '—';
    if ($('sumUserId')) $('sumUserId').textContent = profile.id != null && profile.id !== '' ? ('#' + profile.id) : '—';
    if ($('sumPhone')) {
      $('sumPhone').textContent = this.formatUserPhone(profile.phone || profile.phone_display) || '—';
    }
  },

  setHomeWalletBalanceDisplay(text) {
    const label = text == null || text === '' ? '—' : String(text);
    if ($('sumBalanceUsdt')) $('sumBalanceUsdt').textContent = label;
  },

  setBalanceLoading(on) {
    document.documentElement.classList.toggle('balance-loading', Boolean(on));
    const el = $('sumBalanceUsdt');
    if (el) el.setAttribute('aria-busy', on ? 'true' : 'false');
  },

  setCardsLoading(on) {
    this._cardsUiLoading = Boolean(on);
    document.documentElement.classList.toggle('cards-loading', Boolean(on));
    const skeleton = $('pagoCardSkeleton');
    const empty = $('pagoCardEmpty');
    const waiting = Boolean(on) && !(this.allCards || []).length;
    skeleton?.classList.toggle('hidden', !waiting);
    if (waiting) empty?.classList.add('hidden');
    else if (!(this.allCards || []).length) empty?.classList.remove('hidden');
    skeleton?.setAttribute('aria-busy', waiting ? 'true' : 'false');
  },

  showIdleLogoutNotice() {
    const el = $('authSessionNotice');
    if (!el) return;
    let reason = '';
    try {
      reason = sessionStorage.getItem('eisy_logout_notice') || '';
      if (reason) sessionStorage.removeItem('eisy_logout_notice');
    } catch (_) { /* ignore */ }
    if (reason === 'inactive') {
      el.textContent = this.i18nText(
        'session_idle_notice',
        'You were signed out after 20 minutes of inactivity. Please sign in again.'
      );
      el.classList.remove('hidden');
      return;
    }
    if (reason === 'superseded') {
      el.textContent = this.i18nText(
        'session_superseded_notice',
        'Your session has expired because you logged in from another device'
      );
      el.classList.remove('hidden');
      return;
    }
    el.classList.add('hidden');
  },

  saveWalletCache(data) {
    if (!Auth.user?.id || !data) return;
    try {
      sessionStorage.setItem('eisy_wallet_cache', JSON.stringify({
        userId: Auth.user.id,
        balance_usdt: data.balance_usdt,
        balance_usdt_locked: data.balance_usdt_locked || 0,
        balance_mmk: data.balance_mmk,
      }));
    } catch (_) { /* ignore */ }
  },

  applyCachedWallet() {
    try {
      const raw = JSON.parse(sessionStorage.getItem('eisy_wallet_cache') || 'null');
      if (!raw || Number(raw.userId) !== Number(Auth.user?.id)) return false;
      if (raw.balance_usdt == null && raw.balance_mmk == null) return false;
      this.walletUsdt = raw.balance_usdt;
      this.walletUsdtLocked = raw.balance_usdt_locked || 0;
      this.walletMmk = raw.balance_mmk;
      this.renderWalletBalances({
        balance_usdt: raw.balance_usdt ?? 0,
        balance_usdt_locked: raw.balance_usdt_locked || 0,
        balance_mmk: raw.balance_mmk ?? 0,
      });
      return true;
    } catch (_) {
      return false;
    }
  },

  clearWalletCache() {
    try { sessionStorage.removeItem('eisy_wallet_cache'); } catch (_) { /* ignore */ }
  },

  syncModeScopedHomeWallets() {
    if (this.walletUsdt != null) {
      this.setHomeWalletBalanceDisplay(this.formatUsdt(this.walletUsdt));
    }
  },

  renderWalletBalancesFromCache() {
    if (this.walletUsdt == null && this.walletMmk == null) return false;
    this.renderWalletBalances({
      balance_mmk: this.walletMmk ?? 0,
      balance_usdt: this.walletUsdt ?? 0,
      balance_usdt_locked: this.walletUsdtLocked ?? 0,
    });
    return true;
  },

  async ensureSessionUser({ force = false } = {}) {
    if (!Auth.isLoggedIn()) return null;
    const cached = Auth.user || Auth.load()?.user || null;
    if (cached) this.applySessionUserToUI(cached);

    const incomplete = !cached?.email && !cached?.name;
    if (!force && cached && !incomplete) {
      if (!Auth.isSessionFresh?.()) {
        Auth.api('GET', '/api/auth/me', null, { timeoutMs: 8000 })
          .then((data) => {
            if (!data?.user) return;
            Auth.setSession({
              sessionToken: Auth.sessionToken,
              user: data.user,
              pinToken: Auth.pinToken,
              pinTokenExpiresInSeconds: Math.max(
                0,
                Math.floor(((Auth.pinTokenExpiresAt?.() || 0) - Date.now()) / 1000)
              ),
            });
            this.applySessionUserToUI(data.user);
          })
          .catch(() => {});
      }
      return cached;
    }

    try {
      const data = await Auth.api('GET', '/api/auth/me', null, { timeoutMs: 12000 });
      if (data?.user) {
        Auth.setSession({
          sessionToken: Auth.sessionToken,
          user: data.user,
          pinToken: Auth.pinToken,
          pinTokenExpiresInSeconds: Math.max(
            0,
            Math.floor(((Auth.pinTokenExpiresAt?.() || 0) - Date.now()) / 1000)
          ),
        });
        this.applySessionUserToUI(data.user);
        return data.user;
      }
    } catch (err) {
      if (err.status === 401 || err.code === 'SESSION_INVALID') {
        await Auth.logout();
        this.refreshAuthUI();
        return null;
      }
      console.warn('[Dashboard] ensureSessionUser:', err.message);
      if (cached) return cached;
    }
    return cached;
  },

  renderWalletBalances(data) {
    const mmk = data?.balance_mmk ?? data?.balance ?? 0;
    const usdt = data?.balance_usdt ?? 0;
    const usdtLocked = data?.balance_usdt_locked ?? 0;
    this.walletMmk = mmk;
    this.walletUsdt = usdt;
    this.walletUsdtLocked = usdtLocked;

    let usdtText = data?.usdt_formatted || this.formatUsdt(usdt);
    if (usdtLocked > 0.001) {
      usdtText += ` (${data?.usdt_locked_formatted || this.formatUsdt(usdtLocked)} locked)`;
    }

    // Dashboard Wallet Overview shows USDT only (MMK wallet card removed).
    this.setHomeWalletBalanceDisplay(usdtText);

    if (data?.legacy_migration?.migrated) {
      this.toast(
        `Legacy USD balance converted to your MMK wallet (${data.legacy_migration.mmk_formatted})`,
        'ok'
      );
      this.log(`Legacy USD migrated → ${data.legacy_migration.mmk_formatted}`, 'ok');
    }

    this.updateCardWalletHint();
    this.updateReloadWalletHint();
  },

  setWalletHint(elId, errId, { ok, okMsg, errMsg } = {}) {
    const okEl = $(elId);
    const errEl = $(errId);
    if (okEl) {
      okEl.textContent = okMsg || '';
      okEl.classList.toggle('hidden', !ok || !okMsg);
    }
    if (errEl) {
      errEl.textContent = errMsg || '';
      errEl.classList.toggle('hidden', !errMsg);
    }
  },

  updateCardWalletHint() {
    const p = this.cardPricing;
    const required = p?.total_usdt ?? p?.total_usd_required;
    if (!required) return;
    const available = Number(this.walletUsdt ?? 0);
    const okKey = 'card_wallet_ok_usdt';
    const errKey = 'card_wallet_err_usdt';
    if (available >= required) {
      this.setWalletHint('cardWalletHint', 'cardWalletError', {
        ok: true,
        okMsg: t(okKey, {
          available: this.formatUsdt(available),
          required: this.formatUsdt(required),
        }),
      });
    } else {
      this.setWalletHint('cardWalletHint', 'cardWalletError', {
        errMsg: t(errKey, {
          available: this.formatUsdt(available),
          required: this.formatUsdt(required),
        }),
      });
    }
  },

  updateReloadWalletHint() {
    const preview = this.calculateReloadPreviewUsdtClient(parseFloat($('reloadAmountUsdt')?.value));
    if (!preview || preview.below_min) return;
    const required = preview.deposit_usdt;
    const available = Number(this.walletUsdt ?? 0);
    if (available >= required) {
      this.setWalletHint('reloadWalletHint', 'reloadWalletError', {
        ok: true,
        okMsg: `USDT wallet sufficient — ${this.formatUsdt(required)} total (top-up + service fee) will be deducted pending admin approval.`,
      });
    } else {
      this.setWalletHint('reloadWalletHint', 'reloadWalletError', {
        errMsg: `Insufficient USDT wallet. Need ${this.formatUsdt(required)}, you have ${this.formatUsdt(available)}.`,
      });
    }
  },

  isWalletPaymentMethod(method) {
    return method === 'wallet_usdt';
  },

  getWalletTypeFromMethod(method) {
    if (method === 'wallet_usdt') return 'usdt';
    return null;
  },

  hideDebugOutput(id) {
    const el = $(id);
    if (!el) return;
    el.textContent = '';
    el.classList.add('hidden');
  },

  formatDepositDate(iso) {
    if (!iso) return '—';
    try {
      const normalized = iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`;
      const d = new Date(normalized);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return iso;
    }
  },

  depositPurposeMeta(purpose) {
    if (purpose === 'card_issuance') return { text: 'New Card', cls: '' };
    if (purpose === 'card_reload') return { text: 'Card Reload', cls: 'reload' };
    if (purpose === 'usdt_topup') return { text: 'USDT Wallet Top-Up', cls: 'usdt' };
    if (purpose === 'usdt_p2p') return { text: 'P2P USDT Deposit', cls: 'usdt' };
    return { text: 'MMK Wallet Top-Up (cards only)', cls: 'wallet' };
  },

  isPendingDepositStatus(status) {
    const s = String(status || '').toUpperCase();
    return ['PENDING', 'SUBMITTED', 'UNDER_REVIEW'].includes(s);
  },

  resetUsdtDepositForm() {
    this._usdtDepositRequestInFlight = false;
    this._usdtDepositSubmitInFlight = false;
    this._tronDepositCreateInFlight = false;
    this.setSubmitBusy($('btnSubmitUsdtDeposit'), false, { idleLabel: 'Generate Deposit Request' });
    this.setSubmitBusy($('btnSubmitUsdtProof'), false, { idleLabel: 'Submit USDT Deposit' });
    this.setSubmitBusy($('btnCreateTronDeposit'), false, {
      idleLabel: window.EisyI18n?.t?.('btn_deposit_tron') || 'Get Pay Address',
    });
    const prevNetwork = $('usdtNetwork')?.value || 'tron';
    $('usdtDepositForm')?.reset();
    $('usdtDepositSubmitForm')?.reset();
    if ($('usdtNetwork') && prevNetwork) $('usdtNetwork').value = prevNetwork;
    $('usdtAddressBox')?.classList.add('hidden');
    $('usdtOrderRefBox')?.classList.add('hidden');
    $('usdtDepositSubmitForm')?.classList.add('hidden');
    if ($('usdtActiveDepositId')) $('usdtActiveDepositId').value = '';
    if ($('usdtOrderAmount')) $('usdtOrderAmount').textContent = '—';
    if ($('usdtPayAmountInline')) $('usdtPayAmountInline').textContent = '—';
    if ($('usdtPayNetworkDisplay')) $('usdtPayNetworkDisplay').textContent = '—';
    if ($('usdtPayNetDisplay')) $('usdtPayNetDisplay').textContent = '—';
    if ($('usdtOrderIdDisplay')) $('usdtOrderIdDisplay').textContent = '—';
    if ($('usdtOrderStatus')) {
      $('usdtOrderStatus').textContent = window.EisyI18n?.t?.('usdt_order_status_pending')
        || 'Waiting for USDT transfer — verifying automatically…';
      $('usdtOrderStatus').className = 'status-line';
    }
    if ($('usdtAmount')) $('usdtAmount').disabled = false;
    if ($('usdtNetwork')) $('usdtNetwork').disabled = false;
    if ($('usdtQrCode')) {
      $('usdtQrCode').classList.add('hidden');
      $('usdtQrCode').removeAttribute('src');
    }
    this._usdtDepositAddress = '';
    this._activeTronOrderId = '';
    this._activeDepositOrder = null;
    if (typeof this._tronPollStop === 'function') {
      this._tronPollStop();
      this._tronPollStop = null;
    }
    if (this._tronPollTimer) {
      clearInterval(this._tronPollTimer);
      this._tronPollTimer = null;
    }
  },

  setUsdtOrderStatus(status) {
    const el = $('usdtOrderStatus');
    if (!el) return;
    const t = window.EisyI18n?.t;
    const s = String(status || '').toUpperCase();
    if (s === 'COMPLETED') {
      el.textContent = t?.('usdt_order_status_completed') || 'Payment confirmed — Master Wallet credited!';
      el.className = 'status-line ok';
    } else if (s === 'VERIFYING') {
      el.textContent = t?.('usdt_order_status_verifying') || 'Payment detected — confirming on chain…';
      el.className = 'status-line';
    } else {
      el.textContent = t?.('usdt_order_status_pending') || 'Waiting for USDT transfer — verifying automatically…';
      el.className = 'status-line';
    }
  },

  startTronOrderPolling(orderId) {
    if (!orderId) return;
    if (typeof this._tronPollStop === 'function') {
      this._tronPollStop();
      this._tronPollStop = null;
    }
    if (this._tronPollTimer) {
      clearInterval(this._tronPollTimer);
      this._tronPollTimer = null;
    }
    this._activeTronOrderId = orderId;

    const getOrder = (id) => (window.EisyServices?.deposit?.getTronOrder
      ? window.EisyServices.deposit.getTronOrder(id)
      : Auth.api('GET', `/api/tron/orders/${encodeURIComponent(id)}`));

    if (window.EisyHooks?.depositPolling?.startTronOrderStatusPolling) {
      const handle = window.EisyHooks.depositPolling.startTronOrderStatusPolling({
        orderId,
        intervalMs: 5000,
        getOrder,
        onPending: () => this.setUsdtOrderStatus('PENDING'),
        onCompleted: (order) => this.onTronOrderCompleted(order),
        onError: (err) => console.warn('[tron/deposit poll]', err.message || err),
      });
      this._tronPollTimer = handle.timerRef?.() || null;
      this._tronPollStop = handle.stop;
      return;
    }

    const tick = async () => {
      if (window.EisyScroll?.isScrolling?.()) return;
      try {
        const { order } = await getOrder(orderId);
        const status = String(order?.status || '').toUpperCase();
        if (status === 'COMPLETED') {
          if (this._tronPollTimer) clearInterval(this._tronPollTimer);
          this._tronPollTimer = null;
          this.onTronOrderCompleted(order);
        } else if (status === 'PENDING') {
          this.setUsdtOrderStatus('PENDING');
        }
      } catch (err) {
        console.warn('[tron/deposit poll]', err.message || err);
      }
    };
    tick();
    this._tronPollTimer = setInterval(tick, 5000);
  },

  async onTronOrderCompleted(order) {
    this.setUsdtOrderStatus('COMPLETED');
    this.toast(
      window.EisyI18n?.t?.('usdt_deposit_success_toast') || 'USDT deposit confirmed — Master Wallet credited!',
      'ok'
    );
    this.log(
      `Deposit completed: ${order?.order_id || this._activeTronOrderId || ''}`,
      'ok'
    );
    this.invalidateFetch('wallet', 'deposits', 'transactions');
    await this.loadWallet({ force: true });
    this.loadDepositHistory({ force: true });
    this.loadTransactions();
    setTimeout(() => {
      this.resetUsdtDepositForm();
      this.closeUsdtTopUpModal();
    }, 2500);
  },

  /** Disable a submit button and show an inline spinner while a request is in flight. */
  setSubmitBusy(btn, busy, opts = {}) {
    if (window.EisyHooks?.submitBusy?.setSubmitBusy) {
      return window.EisyHooks.submitBusy.setSubmitBusy(btn, busy, opts);
    }
    if (!btn) return;
    if (busy) {
      if (!btn.dataset.idleLabel) {
        btn.dataset.idleLabel = (btn.textContent || '').trim();
      }
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      btn.classList.add('is-busy');
      const label = opts.loadingLabel || 'Submitting…';
      btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span><span>${label}</span>`;
      return;
    }
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    btn.classList.remove('is-busy');
    btn.textContent = opts.idleLabel || btn.dataset.idleLabel || btn.textContent;
    delete btn.dataset.idleLabel;
  },

  switchDepositTab(_tab) {
    // Legacy hook — USDT top-up lives in a modal now.
    this.openUsdtTopUpModal();
  },

  openUsdtTopUpModal() {
    if (!Auth.isLoggedIn()) {
      this.toast('Sign in to top up your USDT wallet', 'error');
      return;
    }
    $('usdtTopUpModal')?.classList.remove('hidden');
    this.loadDepositFees().catch(() => {});
    this.updateUsdtDepositFeePreview();
    this.loadTronHdDepositAddress().catch(() => {});
  },

  async ensureTronHdDepositAddress() {
    if (this._tronHdDeposit?.address) return this._tronHdDeposit;
    if (this._tronHdDepositPromise) return this._tronHdDepositPromise;
    this._tronHdDepositPromise = (async () => {
      const data = await Auth.api('GET', '/api/tron/wallet/address');
      const address = data?.address;
      if (!address) {
        const err = new Error(data?.error || 'TRON deposit address is unavailable');
        err.code = data?.code;
        throw err;
      }
      this._tronHdDeposit = data;
      return data;
    })().finally(() => {
      this._tronHdDepositPromise = null;
    });
    return this._tronHdDepositPromise;
  },

  paintTronHdDeposit(data) {
    const address = data?.address || '';
    const network = 'TRON (TRC20)';
    this.showUsdtDepositAddress(network, address);
    const errEl = $('tronHdDepositError');
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
    const status = $('usdtOrderStatus');
    if (status) {
      const label = (typeof t === 'function' && t('tron_hd_deposit_status'))
        || 'This address is yours. Confirmed USDT (TRC20) sent here is credited to your wallet.';
      status.textContent = label;
    }
    if (window.EisyComponents?.instantAppView?.paintAddress) {
      window.EisyComponents.instantAppView.paintAddress(address);
    }
    const depositEl = $('usdtWalletDepositAddresses');
    if (depositEl && address) {
      depositEl.setAttribute('data-deposit-provider', 'tron-hd');
      depositEl.innerHTML = `
        <div class="usdt-wallet-address-card" data-deposit-provider="tron-hd">
          <div class="usdt-wallet-address-head">
            <strong>TRON HD deposit</strong>
            <span class="badge-secure">TRC20 · USDT</span>
          </div>
          <img class="usdt-qr" alt="TRON USDT deposit QR code" width="180" height="180"
            src="/api/qr?size=180&data=${encodeURIComponent(address)}" />
          <code class="usdt-address-code">${this.escapeHtml(address)}</code>
          <button type="button" class="btn btn-secondary btn-sm" data-copy-usdt-address="${this.escapeAttr(address)}">Copy Address</button>
        </div>`;
    }
  },

  showTronHdDepositError(message) {
    const text = message || 'TRON deposit address is unavailable';
    ['tronHdDepositError', 'instantTronHdError'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.textContent = text;
      el.classList.remove('hidden');
    });
    const depositEl = $('usdtWalletDepositAddresses');
    if (depositEl && !this._tronHdDeposit?.address) {
      depositEl.innerHTML = `<p class="hint err">${this.escapeHtml(text)}</p>`;
    }
  },

  async loadTronHdDepositAddress() {
    try {
      const data = await this.ensureTronHdDepositAddress();
      this.paintTronHdDeposit(data);
      return data;
    } catch (err) {
      this.showTronHdDepositError(err.message);
      throw err;
    }
  },

  closeUsdtTopUpModal() {
    $('usdtTopUpModal')?.classList.add('hidden');
  },

  closeUsdtTopUpModalAndReset() {
    this.closeUsdtTopUpModal();
    this.resetUsdtDepositForm();
  },

  bindUsdtTopUpModal() {
    $('usdtTopUpModalClose')?.addEventListener('click', () => this.closeUsdtTopUpModal());
    $('usdtTopUpModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'usdtTopUpModal') this.closeUsdtTopUpModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!$('usdtTopUpModal') || $('usdtTopUpModal').classList.contains('hidden')) return;
      this.closeUsdtTopUpModal();
    });
  },

  bindDepositTabs() {
    // Legacy deep-links with data-deposit-tab open the modal instead of inline panels.
    document.querySelectorAll('[data-deposit-tab]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        this.openUsdtTopUpModal();
      });
    });
  },

  async loadUsdtAddresses() {
    if (!Auth.isLoggedIn()) return;
    try {
      const data = window.EisyServices?.deposit
        ? await window.EisyServices.deposit.getUsdtAddresses()
        : await Auth.api('GET', '/api/deposit/usdt-addresses');
      this.usdtAddresses = data;
    } catch (err) {
      console.warn('[usdt addresses]', err.message);
    }
  },

  bindUsdtWalletPage() {
    $('btnRefreshUsdtWallet')?.addEventListener('click', () => this.loadUsdtWalletPage(true));
    $('btnLoadUsdtWalletTx')?.addEventListener('click', () => this.loadUsdtWalletTransactions());
    $('usdtTransferForm')?.addEventListener('submit', (e) => this.submitUsdtTransfer(e));
    $('btnOpenScanPayPage')?.addEventListener('click', () => this.openScanPayModal());
    $('btnOpenWithdrawUsdtPage')?.addEventListener('click', () => {
      if (!Auth.isLoggedIn()) {
        this.toast('Sign in to withdraw USDT', 'error');
        return;
      }
      this.openWithdrawModal();
    });

    $('usdtLinkWalletForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const network = $('usdtLinkNetwork')?.value;
      const address = $('usdtLinkAddress')?.value?.trim();
      const label = $('usdtLinkLabel')?.value?.trim();
      if (!address) return;

      try {
        await Auth.api('POST', '/api/user/usdt-wallet/link', { network, address, label });
        $('usdtLinkWalletForm')?.reset();
        this.toast('Wallet linked successfully', 'ok');
        await this.loadUsdtWalletPage(true);
      } catch (err) {
        this.toast(err.message || 'Failed to link wallet', 'error');
      }
    });

    $('usdtWalletDepositAddresses')?.addEventListener('click', async (e) => {
      if (e.target.closest('[data-open-usdt-topup]')) {
        e.preventDefault();
        this.openUsdtTopUpModal();
        return;
      }
      if (e.target.closest('#btnProvisionUsdtDepositAddresses')) {
        e.preventDefault();
        await this.provisionUsdtDepositAddresses();
        return;
      }
      const btn = e.target.closest('[data-copy-usdt-address]');
      if (!btn) return;
      const addr = btn.dataset.copyUsdtAddress || '';
      if (!addr) return;
      await this.copyToClipboard(addr);
      this.toast('Address copied', 'ok');
    });

    $('usdtWalletDepositAddresses')?.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-copy-deposit-ref]');
      if (!btn) return;
      const ref = btn.dataset.copyDepositRef || '';
      if (!ref) return;
      await this.copyToClipboard(ref);
      this.toast('Deposit reference copied', 'ok');
    });

    $('usdtLinkedWalletsList')?.addEventListener('click', async (e) => {
      const copyBtn = e.target.closest('[data-copy-linked-address]');
      if (copyBtn) {
        const addr = copyBtn.dataset.copyLinkedAddress || '';
        if (addr) {
          await this.copyToClipboard(addr);
          this.toast('Address copied', 'ok');
        }
        return;
      }

      const unlinkBtn = e.target.closest('[data-unlink-wallet]');
      if (unlinkBtn) {
        const id = unlinkBtn.dataset.unlinkWallet;
        if (!id) return;
        if (!window.confirm('Remove this linked wallet from your account?')) return;
        try {
          await Auth.api('DELETE', `/api/user/usdt-wallet/link/${id}`);
          this.toast('Wallet unlinked', 'ok');
          await this.loadUsdtWalletPage(true);
        } catch (err) {
          this.toast(err.message || 'Failed to unlink wallet', 'error');
        }
        return;
      }

      const balanceBtn = e.target.closest('[data-check-onchain-balance]');
      if (balanceBtn) {
        const id = balanceBtn.dataset.checkOnchainBalance;
        const slot = $('usdtLinkedBalance-' + id);
        if (!id || !slot) return;
        slot.textContent = 'Checking…';
        try {
          const data = await Auth.api('GET', `/api/user/usdt-wallet/linked/${id}/balance`);
          if (data.ok) {
            slot.textContent = `$${Number(data.balance_usdt || 0).toFixed(2)} USDT on-chain`;
          } else {
            slot.textContent = data.error || 'Balance unavailable';
          }
        } catch (err) {
          slot.textContent = err.message || 'Balance check failed';
        }
      }
    });
  },

  setUsdtWalletBalancePlaceholders(text) {
    const label = text == null || text === '' ? '—' : String(text);
    if ($('usdtWalletAvailableBalance')) $('usdtWalletAvailableBalance').textContent = label;
    if ($('usdtWalletLockedBalance')) $('usdtWalletLockedBalance').textContent = label;
    if ($('usdtWalletTotalBalance')) $('usdtWalletTotalBalance').textContent = label;
  },

  /**
   * Clear every USDT wallet section that may be stuck on the HTML "Loading…"
   * placeholder so a hang/timeout/PIN gate never leaves the page spinning.
   */
  clearUsdtWalletLoadingState({
    depositMessage = null,
    linkedMessage = null,
    escrowMessage = null,
    txMessage = null,
  } = {}) {
    const depositEl = $('usdtWalletDepositAddresses');
    if (depositEl && depositMessage != null) {
      depositEl.innerHTML = `<p class="hint">${depositMessage}</p>`;
    }

    const linkedEl = $('usdtLinkedWalletsList');
    if (linkedEl && linkedMessage != null) {
      linkedEl.innerHTML = `<p class="hint">${linkedMessage}</p>`;
    }

    const escrowEl = $('usdtEscrowHoldsList');
    if (escrowEl && escrowMessage != null) {
      escrowEl.innerHTML = `<p class="hint">${escrowMessage}</p>`;
    }

    const txEl = $('usdtWalletTxHistory');
    if (txEl && txMessage != null) {
      txEl.innerHTML = `<p class="hint">${txMessage}</p>`;
    }
  },

  /**
   * Map /api/user/wallet (or partial) payloads into USDT wallet page balance fields.
   * Merges into the cached overview so balance-only refreshes never wipe deposit addresses.
   */
  syncUsdtWalletBalancesFromPayload(data) {
    if (!data) return;
    const available = data.balance_usdt ?? data.available_usdt;
    const locked = data.balance_usdt_locked ?? data.locked_usdt ?? 0;
    const total = data.balance_usdt_total
      ?? data.total_usdt
      ?? (Number(available || 0) + Number(locked || 0));
    const merged = {
      ...(this._usdtWalletCache || {}),
      ...data,
      balance_usdt: available,
      balance_usdt_locked: locked,
      balance_usdt_total: total,
      balance_formatted: data.balance_formatted || data.available_formatted || data.usdt_formatted,
      locked_formatted: data.locked_formatted || data.usdt_locked_formatted,
      total_formatted: data.total_formatted || data.usdt_total_formatted,
    };
    // Preserve address lists when the incoming payload is balance-only
    // (e.g. GET /api/user/wallet does not include deposit_addresses).
    if (!Object.prototype.hasOwnProperty.call(data, 'deposit_addresses')
      && this._usdtWalletCache?.deposit_addresses) {
      merged.deposit_addresses = this._usdtWalletCache.deposit_addresses;
    }
    if (!Object.prototype.hasOwnProperty.call(data, 'linked_addresses')
      && this._usdtWalletCache?.linked_addresses) {
      merged.linked_addresses = this._usdtWalletCache.linked_addresses;
    }
    if (!Object.prototype.hasOwnProperty.call(data, 'escrow_holds')
      && this._usdtWalletCache?.escrow_holds) {
      merged.escrow_holds = this._usdtWalletCache.escrow_holds;
    }
    this._usdtWalletCache = merged;
    this.renderUsdtWalletPage(merged);
  },

  async loadUsdtWalletPage(forceRefresh = false) {
    if (!Auth.isLoggedIn()) return;
    const depositEl = $('usdtWalletDepositAddresses');

    // Instant paint from cache — avoid continuous Loading… while network runs.
    if (this._usdtWalletCache) {
      this.renderUsdtWalletPage(this._usdtWalletCache);
      if (!forceRefresh && this._isFresh('usdtWallet')) return;
    }

    // PIN gate: sensitive overview will 403 — show unlock UI instead of spinning forever.
    if (typeof Auth.needsPinUnlock === 'function' && Auth.needsPinUnlock()) {
      if (this.walletUsdt != null) {
        this.syncUsdtWalletBalancesFromPayload({
          balance_usdt: this.walletUsdt,
          balance_usdt_locked: this.walletUsdtLocked || 0,
        });
      } else {
        this.setUsdtWalletBalancePlaceholders('🔒 Locked');
      }
      this.clearUsdtWalletLoadingState({
        depositMessage: 'Unlock with PIN to view your USDT wallet.',
        linkedMessage: 'PIN required.',
        escrowMessage: 'Unlock with PIN to view escrow holds.',
        txMessage: 'Unlock with PIN to view transaction history.',
      });
      this.openPinUnlockModal();
      return;
    }

    return this._withInflight('usdtWallet', async () => {
      if (!this._usdtWalletCache) {
        this.setUsdtWalletBalancePlaceholders('Loading…');
        if (depositEl) depositEl.innerHTML = '<p class="hint">Loading…</p>';
      }

      // Fast path: Turso balance endpoint paints Available/Locked/Total immediately.
      try {
        const bal = await (window.EisyServices?.usdtWallet?.getBalance
          ? window.EisyServices.usdtWallet.getBalance()
          : Auth.api('GET', '/api/user/usdt-wallet/balance', null, { sensitive: true, timeoutMs: 15000 }));
        this.walletUsdt = bal.available_usdt ?? bal.balance_usdt;
        this.walletUsdtLocked = bal.locked_usdt ?? bal.balance_usdt_locked ?? 0;
        this.syncUsdtWalletBalancesFromPayload({
          balance_usdt: this.walletUsdt,
          balance_usdt_locked: this.walletUsdtLocked,
          balance_usdt_total: bal.total_usdt ?? bal.balance_usdt_total,
          balance_formatted: bal.available_formatted || bal.balance_formatted,
          locked_formatted: bal.locked_formatted,
          total_formatted: bal.total_formatted,
          source: bal.source,
        });
        this._markFetched('wallet');
      } catch (balErr) {
        console.warn('[usdt-wallet] fast balance:', balErr.message);
      }

      try {
        const data = await (window.EisyServices?.usdtWallet?.getOverview
          ? window.EisyServices.usdtWallet.getOverview()
          : Auth.api('GET', '/api/user/usdt-wallet', null, { sensitive: true, timeoutMs: 45000 }));
        this._usdtWalletCache = data;
        this.walletUsdt = data.balance_usdt ?? data.available_usdt;
        this.walletUsdtLocked = data.balance_usdt_locked ?? data.locked_usdt ?? 0;
        this._markFetched('usdtWallet');
        this._markFetched('wallet');
        this.renderUsdtWalletPage(data);
        try {
          await this.loadUsdtWalletTransactions();
        } catch (txErr) {
          console.warn('[usdt-wallet] transactions:', txErr.message);
          this.clearUsdtWalletLoadingState({
            txMessage: txErr.message || 'Failed to load transactions',
          });
        }
      } catch (err) {
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
          if (this.walletUsdt != null) {
            this.syncUsdtWalletBalancesFromPayload({
              balance_usdt: this.walletUsdt,
              balance_usdt_locked: this.walletUsdtLocked || 0,
            });
          } else {
            this.setUsdtWalletBalancePlaceholders('🔒 Locked');
          }
          this.clearUsdtWalletLoadingState({
            depositMessage: 'Unlock with PIN to view your USDT wallet.',
            linkedMessage: 'PIN required.',
            escrowMessage: 'Unlock with PIN to view escrow holds.',
            txMessage: 'Unlock with PIN to view transaction history.',
          });
          this.openPinUnlockModal();
          return;
        }

        // Overview failed — still try the wallet balance endpoint so Available/Locked/Total populate.
        try {
          const wallet = await (window.EisyServices?.usdtWallet?.getPlatformWallet
            ? window.EisyServices.usdtWallet.getPlatformWallet()
            : Auth.api('GET', '/api/user/wallet', null, {
              sensitive: true,
              timeoutMs: 20000,
              force: true,
            }));
          this.walletUsdt = wallet.balance_usdt;
          this.walletUsdtLocked = wallet.balance_usdt_locked || 0;
          this._markFetched('wallet');
          this.syncUsdtWalletBalancesFromPayload(wallet);
        } catch (walletErr) {
          if (this.walletUsdt != null) {
            this.syncUsdtWalletBalancesFromPayload({
              balance_usdt: this.walletUsdt,
              balance_usdt_locked: this.walletUsdtLocked || 0,
            });
          } else {
            this.setUsdtWalletBalancePlaceholders('—');
          }
          console.warn('[usdt-wallet] balance fallback failed:', walletErr.message);
        }

        const failMsg = err.code === 'REQUEST_TIMEOUT'
          ? 'USDT wallet request timed out. Tap Refresh to try again.'
          : (err.message || 'Failed to load USDT wallet');
        this.clearUsdtWalletLoadingState({
          depositMessage: failMsg,
          linkedMessage: 'Could not load linked wallets.',
          escrowMessage: 'Could not load escrow holds.',
          txMessage: 'Could not load transactions.',
        });
        console.warn('[usdt-wallet] overview failed:', err.message);
      }
    }, { force: forceRefresh });
  },

  async submitUsdtTransfer(e) {
    e.preventDefault();
    const email = $('usdtTransferEmail')?.value?.trim();
    const amount = parseFloat($('usdtTransferAmount')?.value);
    const note = $('usdtTransferNote')?.value?.trim();
    const statusEl = $('usdtTransferStatus');
    const btn = $('btnSubmitUsdtTransfer');

    if (!email || !Number.isFinite(amount) || amount <= 0) {
      this.toast('Enter a valid recipient email and amount', 'error');
      return;
    }

    const prevLabel = btn?.textContent;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Sending…';
    }
    if (statusEl) statusEl.textContent = '';

    try {
      const idempotencyKey = `xfer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const data = await Auth.api('POST', '/api/user/usdt-wallet/transfer', {
        to_email: email,
        amount_usdt: amount,
        note: note || undefined,
        idempotency_key: idempotencyKey,
      }, { sensitive: true });

      const msg = data.duplicate
        ? 'Transfer already processed'
        : `Sent ${this.formatUsdt(amount)} to ${email}`;
      this.toast(msg, 'ok');
      if (statusEl) statusEl.textContent = msg;
      $('usdtTransferForm')?.reset();
      if (data.wallet) {
        this.syncUsdtWalletBalancesFromPayload({
          balance_usdt: data.wallet.available_usdt ?? data.wallet.balance_usdt,
          balance_usdt_locked: data.wallet.locked_usdt ?? data.wallet.balance_usdt_locked ?? 0,
          balance_usdt_total: data.wallet.total_usdt ?? data.wallet.balance_usdt_total,
          balance_formatted: data.wallet.available_formatted,
          locked_formatted: data.wallet.locked_formatted,
          total_formatted: data.wallet.total_formatted,
        });
      }
      this._usdtWalletCache = null;
      this._markFetched('wallet');
      // Refresh overview in background — balances already updated from transfer response.
      this.loadUsdtWalletPage(true).catch(() => {});
      this.loadWallet({ force: true });
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      this.toast(err.message || 'Transfer failed', 'error');
      if (statusEl) statusEl.textContent = err.message || 'Transfer failed';
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevLabel || 'Send USDT';
      }
    }
  },

  renderUsdtEscrowHolds(holds) {
    const el = $('usdtEscrowHoldsList');
    const panel = $('usdtEscrowPanel');
    if (!el) return;

    const rows = holds || [];
    if (panel) panel.classList.toggle('hidden', !rows.length);

    if (!rows.length) {
      el.innerHTML = '<p class="hint">No active escrow — your full USDT balance is available.</p>';
      return;
    }

    el.innerHTML = rows.map((h) => `
      <div class="usdt-escrow-card">
        <div>
          <strong>${h.label || h.hold_type}</strong>
          <p class="hint" style="margin:0.25rem 0 0">${h.reference_type} #${h.reference_id}</p>
        </div>
        <div style="text-align:right">
          <div><strong>${Number(h.remaining_usdt).toFixed(2)} USDT</strong> locked</div>
          <small class="hint">of ${Number(h.amount_usdt).toFixed(2)} USDT</small>
        </div>
      </div>
    `).join('');
  },

  renderUsdtWalletPage(data) {
    if (!data) return;
    const availableNum = data.balance_usdt ?? data.available_usdt;
    const lockedNum = data.balance_usdt_locked ?? data.locked_usdt ?? 0;
    const totalNum = data.balance_usdt_total
      ?? data.total_usdt
      ?? (Number(availableNum || 0) + Number(lockedNum || 0));
    const availableText = data.balance_formatted
      || data.available_formatted
      || data.usdt_formatted
      || this.formatUsdt(availableNum);
    const lockedText = data.locked_formatted
      || data.usdt_locked_formatted
      || this.formatUsdt(lockedNum);
    const totalText = data.total_formatted
      || data.usdt_total_formatted
      || this.formatUsdt(totalNum);

    if ($('usdtWalletAvailableBalance')) $('usdtWalletAvailableBalance').textContent = availableText;
    if ($('usdtWalletLockedBalance')) $('usdtWalletLockedBalance').textContent = lockedText;
    if ($('usdtWalletTotalBalance')) $('usdtWalletTotalBalance').textContent = totalText;
    if ($('sumBalanceUsdt')) {
      $('sumBalanceUsdt').textContent = Number(lockedNum) > 0
        ? `${availableText} (${lockedText} locked)`
        : availableText;
    }

    this.renderUsdtEscrowHolds(
      Object.prototype.hasOwnProperty.call(data, 'escrow_holds')
        ? data.escrow_holds
        : (this._usdtWalletCache?.escrow_holds || data.escrow_holds)
    );
    if ($('usdtWalletMinDepositHint')) {
      $('usdtWalletMinDepositHint').textContent =
        'Send USDT (TRC20) to your personal TRON HD deposit address.';
    }

    const depositEl = $('usdtWalletDepositAddresses');
    if (depositEl) {
      this.loadTronHdDepositAddress().catch(() => {});
    }

    const linkedEl = $('usdtLinkedWalletsList');
    if (linkedEl && Object.prototype.hasOwnProperty.call(data, 'linked_addresses')) {
      const linked = Array.isArray(data.linked_addresses) ? data.linked_addresses : [];
      linkedEl.innerHTML = linked.length ? linked.map((row) => `
        <div class="usdt-linked-card">
          <div class="usdt-wallet-address-head">
            <strong>${row.label || row.network_label || row.network}</strong>
            <span class="hint">${row.network}</span>
          </div>
          <code class="usdt-address-code">${row.address}</code>
          <div class="usdt-linked-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-copy-linked-address="${this.escapeAttr(row.address)}">Copy</button>
            <button type="button" class="btn btn-secondary btn-sm" data-check-onchain-balance="${row.id}">Check On-Chain</button>
            <button type="button" class="btn btn-secondary btn-sm" data-unlink-wallet="${row.id}">Remove</button>
          </div>
          <p class="hint" id="usdtLinkedBalance-${row.id}" style="margin:0.5rem 0 0"></p>
        </div>
      `).join('') : '<p class="hint">No linked wallets yet.</p>';
    }
  },

  async provisionUsdtDepositAddresses() {
    const depositEl = $('usdtWalletDepositAddresses');
    const btn = $('btnProvisionUsdtDepositAddresses');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Generating…';
    }
    try {
      await Auth.api('POST', '/api/user/usdt-wallet/provision', null, { timeoutMs: 20000 });
      this._usdtWalletCache = null;
      await this.loadUsdtWalletPage(true);
      this.toast('Deposit addresses ready', 'ok');
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      this.toast(err.message || 'Could not generate deposit addresses', 'error');
      if (depositEl && btn) {
        btn.disabled = false;
        btn.textContent = 'Generate deposit addresses';
      }
    }
  },

  escapeAttr(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;');
  },

  escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  async loadUsdtWalletTransactions() {
    if (!Auth.isLoggedIn()) return;
    const el = $('usdtWalletTxHistory');
    if (!el) return;

    if (typeof Auth.needsPinUnlock === 'function' && Auth.needsPinUnlock()) {
      el.innerHTML = '<p class="hint">Unlock with PIN to view transaction history.</p>';
      return;
    }

    try {
      const { transactions } = await (window.EisyServices?.usdtWallet?.getTransactions
        ? window.EisyServices.usdtWallet.getTransactions()
        : Auth.api('GET', '/api/user/usdt-wallet/transactions', null, {
          sensitive: true,
          timeoutMs: 15000,
        }));
      el.innerHTML = transactions?.length ? `
        <table class="data-table">
          <thead><tr><th>Time</th><th>Type</th><th>Network</th><th>Amount</th><th>Balance</th><th>Details</th></tr></thead>
          <tbody>${transactions.map((t) => `
            <tr>
              <td><small>${t.created_at || ''}</small></td>
              <td><code>${t.tx_type || ''}</code></td>
              <td>${t.network || '—'}</td>
              <td>${t.direction === 'credit' ? '+' : t.direction === 'debit' ? '−' : ''}${Number(t.amount_usdt || 0).toFixed(2)} USDT</td>
              <td>${t.balance_after != null ? Number(t.balance_after).toFixed(2) : '—'}</td>
              <td><small>${t.description || ''}${t.tx_hash ? `<br><code>${t.tx_hash}</code>` : ''}</small></td>
            </tr>
          `).join('')}</tbody>
        </table>` : '<p class="hint">No USDT transactions yet.</p>';
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
        el.innerHTML = '<p class="hint">Unlock with PIN to view transaction history.</p>';
        return;
      }
      el.innerHTML = `<p class="hint">${err.code === 'REQUEST_TIMEOUT'
        ? 'Transaction history timed out. Tap Refresh to try again.'
        : (err.message || 'Failed to load transactions')}</p>`;
    }
  },

  showUsdtDepositAddress(network, address) {
    if (window.EisyComponents?.usdtAddressBox?.showUsdtDepositAddress) {
      window.EisyComponents.usdtAddressBox.showUsdtDepositAddress(network, address, {
        onAddressSet: (addr) => { this._usdtDepositAddress = addr; },
      });
      return;
    }
    if ($('usdtNetworkLabel')) $('usdtNetworkLabel').textContent = network;
    $('usdtMerchantName')?.classList.add('hidden');
    if ($('usdtDepositAddress')) {
      $('usdtDepositAddress').textContent = address || '—';
      $('usdtDepositAddress').title = address || '';
    }
    this._usdtDepositAddress = address || '';
    const qr = $('usdtQrCode');
    if (qr && address) {
      qr.src = `/api/qr?size=180&data=${encodeURIComponent(address)}`;
      qr.alt = `${network} deposit QR for ${address}`;
      qr.classList.remove('hidden');
      qr.onerror = () => {
        qr.src = `/assets/qr/placeholder-deposit.png`;
      };
    }
    $('usdtAddressBox')?.classList.remove('hidden');
  },

  async loadDepositPaymentMethods() {
    // Bank payment methods are still used for card reload (manual), not wallet top-up.
    if (
      Array.isArray(this._depositPaymentMethods)
      && this._depositPaymentMethods.length
      && this._isFresh('paymentMethods')
    ) {
      this.populateReloadPaymentMethodOptions();
      return;
    }
    return this._withInflight('paymentMethods', async () => {
    try {
      const data = window.EisyServices?.deposit
        ? await window.EisyServices.deposit.getPaymentMethods()
        : await Auth.api('GET', '/api/deposit/payment-methods');
      this._depositPaymentMethods = Array.isArray(data.payment_methods) ? data.payment_methods : [];
      this._usdtMasterDeposit = data.usdt || null;
      this._markFetched('paymentMethods');
      this.populateCardPaymentMethodOptions();
      this.populateReloadPaymentMethodOptions();
    } catch (err) {
      console.warn('[deposit] payment-methods', err.message);
    }
    });
  },

  paymentMethodOptionValue(id) {
    return `pm:${id}`;
  },

  parseSelectedPaymentMethod(value) {
    const raw = String(value || '');
    if (raw === 'wallet_mmk' || raw === 'wallet_usdt') {
      return { kind: 'wallet', walletType: raw === 'wallet_usdt' ? 'usdt' : 'mmk' };
    }
    if (raw.startsWith('pm:')) {
      const id = parseInt(raw.slice(3), 10);
      const method = (this._depositPaymentMethods || []).find((m) => Number(m.id) === id) || null;
      return { kind: 'bank', paymentMethodId: id, method };
    }
    // Legacy hardcoded names
    if (raw) {
      const method = (this._depositPaymentMethods || []).find(
        (m) => String(m.bank_name).toLowerCase() === raw.toLowerCase()
      ) || null;
      return {
        kind: 'bank',
        paymentMethodId: method?.id || null,
        paymentMethodName: raw,
        method,
      };
    }
    return { kind: 'unknown' };
  },

  populateCardPaymentMethodOptions() {
    const hidden = $('cardPaymentMethod');
    const label = $('cardPayFromUsdt');
    if (hidden) hidden.value = 'wallet_usdt';
    if (label && typeof t === 'function') {
      label.textContent = t('pay_usdt_wallet_issuance');
    }
  },

  populateReloadPaymentMethodOptions() {
    const hidden = $('reloadPaymentMethod');
    if (hidden) hidden.value = 'wallet_usdt';
  },

  renderPaymentAccountDetails(method, {
    boxId,
    bankId,
    nameId,
    numberId,
    qrId,
  } = {}) {
    const box = boxId ? $(boxId) : null;
    if (!box) return;
    if (!method) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    if (bankId && $(bankId)) $(bankId).textContent = method.bank_name || '—';
    if (nameId && $(nameId)) $(nameId).textContent = method.account_name || '—';
    if (numberId && $(numberId)) $(numberId).textContent = method.account_number || '—';
    if (qrId && $(qrId)) {
      const qr = $(qrId);
      const qrUrl = method.qr_code_image_url
        || method.qr_code_url
        || (method.account_number
          ? `/api/qr?size=180&data=${encodeURIComponent(method.account_number)}`
          : '');
      if (qrUrl) {
        qr.src = qrUrl;
        qr.classList.remove('hidden');
        qr.onerror = () => {
          if (method.account_number) {
            qr.src = `/api/qr?size=180&data=${encodeURIComponent(method.account_number)}`;
          } else {
            qr.classList.add('hidden');
          }
        };
      } else {
        qr.classList.add('hidden');
        qr.removeAttribute('src');
      }
    }
  },

  updateReloadManualPaymentDetails() {
    const selected = this.parseSelectedPaymentMethod($('reloadPaymentMethod')?.value);
    this.renderPaymentAccountDetails(selected.kind === 'bank' ? selected.method : null, {
      boxId: 'reloadPaymentMethodDetails',
      bankId: 'reloadPayBankName',
      nameId: 'reloadPayAccountName',
      numberId: 'reloadPayAccountNumber',
    });
  },

  renderMmkPaymentDetails(method) {
    const box = $('mmkPaymentMethodDetails');
    if (!box) return;
    if (!method) {
      box.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    if ($('mmkPayBankName')) $('mmkPayBankName').textContent = method.bank_name || '—';
    if ($('mmkPayAccountName')) $('mmkPayAccountName').textContent = method.account_name || '—';
    if ($('mmkPayAccountNumber')) $('mmkPayAccountNumber').textContent = method.account_number || '—';
    const qr = $('mmkPayQrImg');
    if (qr) {
      const qrUrl = method.qr_code_image_url
        || method.qr_code_url
        || (method.account_number
          ? `/api/qr?size=180&data=${encodeURIComponent(method.account_number)}`
          : '');
      if (qrUrl) {
        qr.src = qrUrl;
        qr.classList.remove('hidden');
        qr.onerror = () => {
          if (method.account_number) {
            qr.src = `/api/qr?size=180&data=${encodeURIComponent(method.account_number)}`;
          } else {
            qr.classList.add('hidden');
          }
        };
      } else {
        qr.classList.add('hidden');
        qr.removeAttribute('src');
      }
    }
  },

  esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  },

  bindP2pMarket() {
    if (!document.getElementById('pageP2p')) return;
    this._p2pTab = 'buy';

    document.querySelectorAll('.p2p-tab[data-p2p-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.switchP2pTab(btn.dataset.p2pTab);
        this.loadP2pMarket();
      });
    });

    // Wallet dashboard "Sell USDT / Convert to MMK" → dedicated convert modal
    const openSell = (e) => {
      e.preventDefault();
      this.openSellConvertUsdt();
    };
    $('btnSellConvertUsdt')?.addEventListener('click', openSell);
    $('btnSellConvertUsdtPage')?.addEventListener('click', openSell);

    $('p2pNetworkFilter')?.addEventListener('change', () => this.loadP2pMarket());
    $('btnRefreshP2pMarket')?.addEventListener('click', () => this.loadP2pPage());
    $('btnRefreshMyP2pAds')?.addEventListener('click', () => this.loadMyP2pAds());
    $('btnPostP2pAd')?.addEventListener('click', () => this.openPostP2pAdModal());
    $('p2pMyAdsList')?.addEventListener('click', (e) => {
      const cancelBtn = e.target.closest('[data-cancel-p2p-ad]');
      if (cancelBtn) this.cancelP2pAd(parseInt(cancelBtn.dataset.id, 10));
    });
    $('btnRefreshP2pActiveOrders')?.addEventListener('click', () => this.loadP2pActiveOrders());
    $('p2pActiveOrdersList')?.addEventListener('click', (e) => {
      const viewReceipt = e.target.closest('[data-p2p-view-receipt]');
      const sellerDispute = e.target.closest('[data-p2p-seller-dispute]');
      const sellerRelease = e.target.closest('[data-p2p-seller-release]');
      const reopen = e.target.closest('[data-p2p-reopen-order]');

      if (viewReceipt) {
        e.preventDefault();
        const orderId = parseInt(viewReceipt.dataset.orderId, 10);
        const order = (this._p2pActiveOrders || []).find((o) => o.id === orderId && o.order_type === 'buy');
        if (order) this.viewP2pOrderPaymentProof(order);
        else this.toast('Payment proof not available', 'error');
        return;
      }

      if (sellerDispute) {
        e.preventDefault();
        const orderType = sellerDispute.dataset.orderType || 'buy';
        const orderId = parseInt(sellerDispute.dataset.orderId, 10);
        const order = (this._p2pActiveOrders || []).find((o) => o.id === orderId && o.order_type === orderType);
        if (order) this.openP2pSellerDisputeModal(order);
        return;
      }

      if (sellerRelease) {
        e.preventDefault();
        const orderId = parseInt(sellerRelease.dataset.orderId, 10);
        const order = (this._p2pActiveOrders || []).find((o) => o.id === orderId && o.order_type === 'buy');
        if (order) {
          this._p2pBuyOrder = order;
          this.promptP2pBuyReleaseConfirm(order.id);
        }
        return;
      }

      if (!reopen) return;
      const orderType = reopen.dataset.orderType;
      const orderId = parseInt(reopen.dataset.orderId, 10);
      this.resumeP2pOrder(orderType, orderId);
    });
    $('p2pMarketList')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-p2p-trade]');
      if (!btn) return;
      const id = parseInt(btn.dataset.id, 10);
      const side = btn.dataset.p2pTrade;
      const listing = (this._p2pListings || []).find((l) => l.id === id);
      if (listing) this.startP2pTrade(listing, side);
    });
  },

  switchP2pTab(tab) {
    this._p2pTab = tab === 'sell' ? 'sell' : 'buy';
    document.querySelectorAll('.p2p-tab[data-p2p-tab]').forEach((b) => {
      const active = b.dataset.p2pTab === this._p2pTab;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  },

  openSellConvertUsdt() {
    if (!Auth.isLoggedIn()) {
      this.toast('Sign in to sell USDT / convert to MMK', 'error');
      return;
    }
    if (Auth.needsPinUnlock()) {
      this.openPinUnlockModal();
      this.toast('Unlock your PIN to continue', 'error');
      return;
    }
    this.openSellUsdtMmkModal();
  },

  SELL_USDT_BANK_METHODS: ['KPay', 'KBZ Bank', 'CB Pay', 'CB Bank', 'AYA Pay', 'AYA Bank', 'WavePay'],

  openSellUsdtMmkModal() {
    $('sellUsdtMmkForm')?.classList.remove('hidden');
    $('sellUsdtSuccessBox')?.classList.add('hidden');
    if ($('sellUsdtOutput')) $('sellUsdtOutput').textContent = '';
    if ($('sellUsdtBankMethod')) $('sellUsdtBankMethod').value = '';
    if ($('sellUsdtAccountName')) $('sellUsdtAccountName').value = '';
    if ($('sellUsdtAccountNumber')) $('sellUsdtAccountNumber').value = '';
    const balHint = $('sellUsdtBalanceHint');
    if (balHint) balHint.textContent = this.formatWithdrawBalanceHint();
    $('sellUsdtMmkModal')?.classList.remove('hidden');
    this.loadWithdrawalFees({ force: true }).then(() => {
      const min = Number(this.withdrawalFees?.minimum_usdt_withdrawal ?? 10);
      if ($('sellUsdtAmount')) {
        $('sellUsdtAmount').value = min > 0 ? min.toFixed(2) : '';
      }
      const minHint = $('sellUsdtMinHint');
      if (minHint) minHint.textContent = `Minimum withdrawal: $${min.toFixed(2)} USDT`;
      this.updateSellUsdtMmkPreview();
    }).catch(() => {
      this.updateSellUsdtMmkPreview();
    });
    if (Auth.isLoggedIn() && !Auth.needsPinUnlock()) {
      this.loadUsdtWalletPage(true).catch(() => {});
    }
  },

  closeSellUsdtMmkModal() {
    $('sellUsdtMmkModal')?.classList.add('hidden');
  },

  calculateSellUsdtMmkPreviewClient(amountUsdt) {
    return this.calculateWithdrawFeePreviewClient(amountUsdt, this.withdrawalFees, {
      network: 'BANK',
      method: 'bank',
    });
  },

  updateSellUsdtMmkPreview() {
    const amount = parseFloat($('sellUsdtAmount')?.value);
    const preview = this.calculateSellUsdtMmkPreviewClient(amount);
    const rate = Number(this.withdrawalFees?.mmk_to_usd_rate || 4500);

    if ($('sellUsdtPreviewRate')) {
      $('sellUsdtPreviewRate').textContent = `1 USDT = ${rate.toLocaleString()} MMK`;
    }

    if (!preview) {
      if ($('sellUsdtPreviewFee')) $('sellUsdtPreviewFee').textContent = '—';
      if ($('sellUsdtPreviewNet')) $('sellUsdtPreviewNet').textContent = '—';
      if ($('sellUsdtPreviewMmk')) $('sellUsdtPreviewMmk').textContent = '—';
      if ($('sellUsdtPreviewSummary')) {
        $('sellUsdtPreviewSummary').textContent = 'Enter an amount to preview the MMK payout.';
      }
      return;
    }

    if ($('sellUsdtPreviewFee')) $('sellUsdtPreviewFee').textContent = preview.fee_label;
    if ($('sellUsdtPreviewNet')) $('sellUsdtPreviewNet').textContent = `$${preview.net_usdt.toFixed(2)} USDT`;
    if ($('sellUsdtPreviewMmk')) {
      $('sellUsdtPreviewMmk').textContent = `${Math.round(preview.amount_mmk).toLocaleString()} MMK`;
    }

    let summary = `$${preview.amount_usdt.toFixed(2)} − ${preview.fee_label} = $${preview.net_usdt.toFixed(2)} USDT → ${Math.round(preview.amount_mmk).toLocaleString()} MMK.`;
    if (preview.below_minimum) summary = `Minimum withdrawal is $${preview.minimum_usdt_withdrawal.toFixed(2)} USDT.`;
    if (preview.invalid_net) summary = 'Amount too small after fee.';
    if ($('sellUsdtPreviewSummary')) $('sellUsdtPreviewSummary').textContent = summary;
  },

  bindSellUsdtMmkModal() {
    if (this._sellUsdtMmkBound) return;
    this._sellUsdtMmkBound = true;

    $('sellUsdtMmkModalClose')?.addEventListener('click', () => this.closeSellUsdtMmkModal());
    $('sellUsdtMmkModal')?.addEventListener('click', (e) => {
      if (e.target === $('sellUsdtMmkModal')) this.closeSellUsdtMmkModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const modal = $('sellUsdtMmkModal');
      if (modal && !modal.classList.contains('hidden')) this.closeSellUsdtMmkModal();
    });
    $('sellUsdtAmount')?.addEventListener('input', () => this.updateSellUsdtMmkPreview());

    $('sellUsdtMmkForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const bankName = $('sellUsdtBankMethod')?.value?.trim();
      const accountName = $('sellUsdtAccountName')?.value?.trim();
      const accountNumber = $('sellUsdtAccountNumber')?.value?.trim();
      const amount = parseFloat($('sellUsdtAmount')?.value);
      const preview = this.calculateSellUsdtMmkPreviewClient(amount);

      if (!bankName || !this.SELL_USDT_BANK_METHODS.includes(bankName)) {
        this.toast(typeof t === 'function' ? t('sell_usdt_bank_required') : 'Select a bank or wallet', 'error');
        return;
      }
      if (!accountName || accountName.length < 2) {
        this.toast('Enter the account holder name', 'error');
        return;
      }
      if (!accountNumber || accountNumber.replace(/\s+/g, '').length < 5) {
        this.toast('Enter a valid account number or phone number', 'error');
        return;
      }
      if (!preview || preview.below_minimum || preview.invalid_net) {
        this.toast('Enter a valid USDT amount', 'error');
        return;
      }
      if (Number(this.walletUsdt ?? 0) < preview.amount_usdt) {
        this.toast(`Insufficient USDT balance. Need $${preview.amount_usdt.toFixed(2)} USDT.`, 'error');
        return;
      }

      const btn = $('btnSubmitSellUsdtMmk');
      const prevLabel = btn?.textContent;
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Submitting…';
      }

      try {
        const payload = {
          payout_method: 'bank',
          amount_usdt: preview.amount_usdt,
          bank_name: bankName,
          account_name: accountName,
          account_number: accountNumber,
        };
        const data = await (window.EisyServices?.withdrawal?.createUsdt
          ? window.EisyServices.withdrawal.createUsdt(payload)
          : Auth.api('POST', '/api/withdrawal/usdt', payload, { sensitive: true }));

        if (data.success === false) {
          throw Object.assign(new Error(data.error || data.message || 'Conversion failed'), {
            code: data.code || 'WITHDRAWAL_FAILED',
          });
        }

        if (data.wallet) {
          this.walletUsdt = data.wallet.balance_usdt;
          this.walletMmk = data.wallet.balance_mmk ?? this.walletMmk;
          if ($('sumBalanceUsdt')) {
            $('sumBalanceUsdt').textContent = data.wallet.usdt_formatted
              || `$ ${Number(data.wallet.balance_usdt).toFixed(2)} USDT`;
          }
          if ($('sumBalanceMmk') && data.wallet.mmk_formatted) {
            $('sumBalanceMmk').textContent = data.wallet.mmk_formatted;
          }
        }

        $('sellUsdtMmkForm')?.classList.add('hidden');
        $('sellUsdtSuccessBox')?.classList.remove('hidden');
        if ($('sellUsdtRefCode')) $('sellUsdtRefCode').textContent = data.ref_code || data.withdrawal?.ref_code || '—';
        const mmk = data.breakdown?.amount_mmk ?? preview.amount_mmk;
        if ($('sellUsdtSuccessMessage')) {
          $('sellUsdtSuccessMessage').textContent = data.message
            || `Request submitted. ${Math.round(mmk || 0).toLocaleString()} MMK will be paid after admin review (within 5 working days).`;
        }
        this.toast('Conversion request submitted for review', 'ok');
        this.log(`Sell USDT→MMK ${data.ref_code || ''} submitted`, 'ok');
        this.loadWallet({ force: true }).catch(() => {});
      } catch (err) {
        this.toast(err.message || 'Failed to submit conversion', 'error');
        this.log(err.message || 'Sell USDT failed', 'error');
        if ($('sellUsdtOutput')) $('sellUsdtOutput').textContent = err.message || String(err);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevLabel || (typeof t === 'function' ? t('btn_submit_sell_usdt') : 'Submit Conversion Request');
        }
      }
    });
  },

  startP2pTrade(listing, side) {
    if (!Auth.isLoggedIn()) {
      this.toast('Please log in to trade', 'error');
      return;
    }
    if (!this.isKycVerified()) {
      this.promptP2pKycGate();
      return;
    }
    if (side === 'buy') {
      this.openP2pBuyModal(listing);
      return;
    }
    this.openP2pSellModal(listing);
  },

  isKycVerified() {
    return this._kycStatus?.is_verified === true
      || (Auth.user?.kyc_status || '').toUpperCase() === 'VERIFIED'
      || Auth.user?.is_kyc_verified === true;
  },

  async loadKycStatus(opts = {}) {
    const force = Boolean(opts && opts.force);
    if (!force && this._isFresh('kyc') && this._kycStatus) {
      this.updateKycSettingsUI?.();
      return this._kycStatus;
    }
    if (!Auth.isLoggedIn()) {
      this._kycStatus = null;
      return null;
    }
    try {
      const data = await Auth.api('GET', '/api/kyc/status');
      this._kycStatus = data;
      this._markFetched('kyc');
      if (Auth.user) {
        Auth.user.kyc_status = data.kyc_status;
        Auth.user.is_kyc_verified = data.is_verified;
      }
      this.updateKycSettingsUI();
      return data;
    } catch (_) {
      return null;
    }
  },

  updateKycSettingsUI() {
    const el = $('settingsKycStatus');
    const btn = $('btnOpenKycModal');
    if (!el) return;
    const status = (this._kycStatus?.kyc_status || Auth.user?.kyc_status || 'UNVERIFIED').toUpperCase();
    const labels = {
      UNVERIFIED: 'Not verified',
      PENDING_REVIEW: 'Pending admin review',
      VERIFIED: 'Verified ✓',
      REJECTED: 'Rejected — please resubmit',
    };
    el.textContent = `Identity status: ${labels[status] || status}`;
    if (btn) {
      btn.textContent = status === 'VERIFIED' ? 'View KYC Status' : (status === 'PENDING_REVIEW' ? 'KYC Under Review' : 'Complete KYC');
      btn.disabled = status === 'PENDING_REVIEW';
      btn.classList.toggle('btn-primary', status !== 'VERIFIED');
      btn.classList.toggle('btn-secondary', status === 'VERIFIED');
    }
    const intro = $('kycModalIntro');
    if (intro) {
      if (status === 'VERIFIED') {
        intro.textContent = 'Your identity is verified. You can post ads and place P2P orders.';
      } else if (status === 'PENDING_REVIEW') {
        intro.textContent = 'Your ID is under review. P2P trading unlocks after an admin approves it. Virtual cards do not need KYC.';
      } else if (status === 'REJECTED') {
        const reason = this._kycStatus?.latest_submission?.rejection_reason;
        intro.textContent = reason
          ? `Previous submission rejected: ${reason}. Resubmit your NRC or Passport to trade P2P.`
          : 'Please resubmit your NRC or Passport to trade P2P.';
      } else {
        intro.textContent = 'Submit your NRC or Passport to trade P2P. Virtual Visa cards do not need KYC.';
      }
    }
  },

  promptP2pKycGate() {
    if (!Auth.isLoggedIn()) return;
    const apply = () => {
      if (typeof AppNav !== 'undefined' && AppNav.currentPage !== 'p2p') return;
      if (this.isKycVerified()) {
        this.closeKycGateModal();
        return;
      }
      const status = (this._kycStatus?.kyc_status || Auth.user?.kyc_status || 'UNVERIFIED').toUpperCase();
      const message = status === 'PENDING_REVIEW'
        ? 'Your ID is under review. P2P trading unlocks after an admin approves it.'
        : 'Complete identity verification before posting ads or placing P2P orders.';
      this.showKycGateModal(message);
    };
    if (!this._kycStatus && !Auth.user?.kyc_status) {
      this.loadKycStatus({ force: true }).then(apply).catch(() => {});
      return;
    }
    apply();
    if (!this.isKycVerified()) {
      this.loadKycStatus({ force: true }).then(apply).catch(() => {});
    }
  },

  async loadKycStatusUI() {
    await this.loadKycStatus();
  },

  showKycGateModal(message) {
    if ($('kycGateMessage')) {
      $('kycGateMessage').textContent = message || 'KYC Verification Required to Trade P2P';
    }
    const status = (this._kycStatus?.kyc_status || Auth.user?.kyc_status || '').toUpperCase();
    const completeBtn = $('kycGateCompleteBtn');
    if (completeBtn) {
      completeBtn.textContent = status === 'PENDING_REVIEW' ? 'View KYC Status' : 'Complete KYC Now';
    }
    $('kycGateModal')?.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  closeKycGateModal() {
    const modal = $('kycGateModal');
    const wasOpen = Boolean(modal && !modal.classList.contains('hidden'));
    modal?.classList.add('hidden');
    if (wasOpen) document.body.classList.remove('sidebar-scroll-lock');
  },

  openKycModal() {
    this.closeKycGateModal();
    if ($('kycFormError')) $('kycFormError').textContent = '';
    this._kycCompressedFiles = {};
    this.setKycPhotoStatus('front', '', null);
    this.setKycPhotoStatus('back', '', null);
    this.setKycPhotoStatus('selfie', '', null);
    this.setKycCompressBanner('', false);
    this.setKycSubmitBusy(false);
    const status = (this._kycStatus?.kyc_status || '').toUpperCase();
    const form = $('kycForm');
    if (form) form.classList.toggle('hidden', status === 'PENDING_REVIEW' || status === 'VERIFIED');
    $('kycModal')?.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  closeKycModal() {
    $('kycModal')?.classList.add('hidden');
    document.body.classList.remove('sidebar-scroll-lock');
  },

  _kycCompressedFiles: {},

  formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  },

  setKycPhotoStatus(kind, message, state) {
    const map = {
      front: 'kycFrontPhotoStatus',
      back: 'kycBackPhotoStatus',
      selfie: 'kycSelfiePhotoStatus',
    };
    const el = $(map[kind]);
    if (!el) return;
    el.textContent = message || '';
    el.classList.remove('is-compressing', 'is-ok', 'is-error');
    if (state) el.classList.add(state);
  },

  setKycCompressBanner(message, visible) {
    const el = $('kycCompressStatus');
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('hidden', !visible);
  },

  setKycSubmitBusy(busy) {
    const btn = $('kycSubmitBtn');
    if (!btn) return;
    btn.disabled = Boolean(busy);
    btn.textContent = busy ? 'Compressing photos…' : 'Submit for Review';
  },

  async ensureImageCompression() {
    if (typeof window.imageCompression === 'function') return window.imageCompression;
    if (this._imageCompressionPromise) return this._imageCompressionPromise;
    this._imageCompressionPromise = new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-eisy-image-compression]');
      if (existing) {
        existing.addEventListener('load', () => resolve(window.imageCompression));
        existing.addEventListener('error', () => reject(new Error('image compression script failed')));
        return;
      }
      const s = document.createElement('script');
      s.src = '/vendor/browser-image-compression.js?v=20260812a';
      s.async = true;
      s.dataset.eisyImageCompression = '1';
      s.onload = () => resolve(window.imageCompression);
      s.onerror = () => reject(new Error('image compression script failed'));
      document.head.appendChild(s);
    }).catch((err) => {
      this._imageCompressionPromise = null;
      throw err;
    });
    return this._imageCompressionPromise;
  },

  canCompressKycImages() {
    // Compression lib is lazy-loaded; FileReader is the hard prerequisite.
    return typeof FileReader === 'function';
  },

  shouldUseKycCompressionWorker() {
    if (typeof Worker !== 'function') return false;
    // Workers in native shells often lack FileReader even when the main page has it.
    try {
      if (window.Capacitor?.isNativePlatform?.()) return false;
    } catch (_) { /* ignore */ }
    if (typeof window !== 'undefined' && window.cordova) return false;
    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
    if (/ReactNative|Hermes/i.test(ua)) return false;
    return true;
  },

  async compressKycImage(file, { onProgress } = {}) {
    if (!file || !/^image\//.test(file.type)) {
      throw new Error('Please select an image file');
    }
    // Already small enough — skip work
    if (file.size <= 900 * 1024 && file.size > 0) {
      return file;
    }
    if (!this.canCompressKycImages()) {
      console.warn('[kyc] FileReader/imageCompression unavailable — uploading original');
      return file;
    }
    let compressFn;
    try {
      compressFn = await this.ensureImageCompression();
    } catch (err) {
      console.warn('[kyc] imageCompression load failed — uploading original', err);
      return file;
    }
    if (typeof compressFn !== 'function') {
      console.warn('[kyc] imageCompression unavailable — uploading original');
      return file;
    }

    const options = {
      maxSizeMB: 1,
      maxWidthOrHeight: 1920,
      useWebWorker: this.shouldUseKycCompressionWorker(),
      // Prefer local vendor copy so workers don't hit CDN
      libURL: '/vendor/browser-image-compression.js?v=20260812a',
      initialQuality: 0.8,
      fileType: 'image/jpeg',
      onProgress: typeof onProgress === 'function'
        ? (p) => onProgress(Math.round(Number(p) || 0))
        : undefined,
    };

    let compressed;
    try {
      compressed = await compressFn(file, options);
    } catch (err) {
      console.warn('[kyc] image compression failed — uploading original', err);
      return file;
    }
    // Ensure File has a stable name for multer / UX
    if (!(compressed instanceof File)) {
      compressed = new File([compressed], file.name.replace(/\.\w+$/, '') + '.jpg', {
        type: compressed.type || 'image/jpeg',
        lastModified: Date.now(),
      });
    } else if (!/\.jpe?g$/i.test(compressed.name)) {
      compressed = new File([compressed], file.name.replace(/\.\w+$/, '') + '.jpg', {
        type: 'image/jpeg',
        lastModified: compressed.lastModified || Date.now(),
      });
    }
    return compressed;
  },

  async prepareKycPhoto(kind, file) {
    if (!file) {
      delete this._kycCompressedFiles[kind];
      this.setKycPhotoStatus(kind, '', null);
      return null;
    }
    this.setKycPhotoStatus(
      kind,
      'Compressing… 0% · original ' + this.formatFileSize(file.size),
      'is-compressing'
    );
    try {
      const compressed = await this.compressKycImage(file, {
        onProgress: (pct) => {
          this.setKycPhotoStatus(
            kind,
            'Compressing… ' + pct + '% · original ' + this.formatFileSize(file.size),
            'is-compressing'
          );
        },
      });
      this._kycCompressedFiles[kind] = compressed;
      const same = compressed === file || compressed.size >= file.size * 0.98;
      this.setKycPhotoStatus(
        kind,
        same
          ? 'Ready · ' + this.formatFileSize(compressed.size)
          : 'Compressed ' + this.formatFileSize(file.size) + ' → ' + this.formatFileSize(compressed.size),
        'is-ok'
      );
      return compressed;
    } catch (err) {
      delete this._kycCompressedFiles[kind];
      this.setKycPhotoStatus(kind, err.message || 'Compression failed', 'is-error');
      throw err;
    }
  },

  bindKycModal() {
    $('kycModalClose')?.addEventListener('click', () => this.closeKycModal());
    $('kycModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'kycModal') this.closeKycModal();
    });
    $('btnOpenKycModal')?.addEventListener('click', () => this.openKycModal());
    $('kycGateCompleteBtn')?.addEventListener('click', () => this.openKycModal());
    $('kycGateCloseBtn')?.addEventListener('click', () => this.closeKycGateModal());
    $('kycGateModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'kycGateModal') this.closeKycGateModal();
    });
    $('kycForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitKycForm();
    });

    const photoInputs = [
      ['kycFrontPhoto', 'front'],
      ['kycBackPhoto', 'back'],
      ['kycSelfiePhoto', 'selfie'],
    ];
    photoInputs.forEach(([id, kind]) => {
      $(id)?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0] || null;
        if ($('kycFormError')) $('kycFormError').textContent = '';
        try {
          await this.prepareKycPhoto(kind, file);
        } catch (_) {
          // Status already set; keep original selection for retry on submit
        }
      });
    });
  },

  async submitKycForm() {
    if ($('kycFormError')) $('kycFormError').textContent = '';
    const frontInput = $('kycFrontPhoto');
    const backInput = $('kycBackPhoto');
    const selfieInput = $('kycSelfiePhoto');
    const frontRaw = frontInput?.files?.[0];
    const backRaw = backInput?.files?.[0];
    const selfieRaw = selfieInput?.files?.[0];

    if (!frontRaw || !backRaw || !selfieRaw) {
      if ($('kycFormError')) $('kycFormError').textContent = 'Please attach front, back, and selfie photos.';
      return;
    }
    if (!$('kycDateOfBirth')?.value) {
      if ($('kycFormError')) $('kycFormError').textContent = 'Date of birth is required for KYC verification.';
      return;
    }
    if (
      !$('kycAddressLine1')?.value?.trim()
      || !$('kycAddressCity')?.value?.trim()
      || !$('kycAddressState')?.value?.trim()
      || !$('kycAddressPostal')?.value?.trim()
    ) {
      if ($('kycFormError')) {
        $('kycFormError').textContent = 'Address (street, city, state/region, postal code) is required for KYC verification.';
      }
      return;
    }

    this.setKycSubmitBusy(true);
    this.setKycCompressBanner('Compressing photos before upload…', true);

    try {
      const front = this._kycCompressedFiles.front
        || await this.prepareKycPhoto('front', frontRaw);
      const back = this._kycCompressedFiles.back
        || await this.prepareKycPhoto('back', backRaw);
      const selfie = this._kycCompressedFiles.selfie
        || await this.prepareKycPhoto('selfie', selfieRaw);

      this.setKycCompressBanner('Uploading compressed photos…', true);

      const formData = new FormData();
      formData.append('full_name', $('kycFullName')?.value?.trim() || '');
      formData.append('id_type', $('kycIdType')?.value || 'NRC');
      formData.append('id_number', $('kycIdNumber')?.value?.trim() || '');
      formData.append('date_of_birth', $('kycDateOfBirth')?.value?.trim() || '');
      formData.append('address_line1', $('kycAddressLine1')?.value?.trim() || '');
      formData.append('address_line2', $('kycAddressLine2')?.value?.trim() || '');
      formData.append('address_city', $('kycAddressCity')?.value?.trim() || '');
      formData.append('address_state', $('kycAddressState')?.value?.trim() || '');
      formData.append('address_postal', $('kycAddressPostal')?.value?.trim() || '');
      formData.append('address_country', $('kycAddressCountry')?.value?.trim() || 'MMR');
      formData.append('front_photo', front, front.name || 'front.jpg');
      formData.append('back_photo', back, back.name || 'back.jpg');
      formData.append('selfie_photo', selfie, selfie.name || 'selfie.jpg');

      const data = await Auth.apiForm('/api/kyc/submit', formData, { sensitive: true });
      this.toast(data.message || 'KYC submitted', 'ok');
      this._kycCompressedFiles = {};
      this.closeKycModal();
      await this.loadKycStatus();
    } catch (err) {
      if ($('kycFormError')) $('kycFormError').textContent = err.message || 'Failed to submit KYC';
      if (err.code === 'KYC_REQUIRED') this.showKycGateModal(err.message);
    } finally {
      this.setKycCompressBanner('', false);
      this.setKycSubmitBusy(false);
    }
  },

  handleP2pKycError(err) {
    if (err.code === 'KYC_REQUIRED' || err.status === 403) {
      this.showKycGateModal(err.message || 'KYC Verification Required to Trade P2P');
      return true;
    }
    return false;
  },

  bindP2pSellModal() {
    if (!document.getElementById('p2pSellModal')) return;
    this._p2pSellListing = null;
    this._p2pSellOrder = null;

    $('p2pSellModalClose')?.addEventListener('click', () => this.closeP2pSellModal());
    $('p2pSellDoneCloseBtn')?.addEventListener('click', () => this.closeP2pSellModal());
    $('p2pSellModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'p2pSellModal') this.closeP2pSellModal();
    });

    $('p2pSellAmountUsdt')?.addEventListener('input', () => this.updateP2pSellPreviews());
    $('p2pSellPaymentMethod')?.addEventListener('change', () => this.updateP2pSellBankField());
    $('p2pSellContinueBtn')?.addEventListener('click', () => this.submitP2pSellOrder());
    $('p2pSellConfirmMmkBtn')?.addEventListener('click', () => this.confirmP2pSellMmkAndRelease());
    $('p2pSellCancelBtn')?.addEventListener('click', () => this.cancelP2pSellOrder());
    $('p2pSellCopyRefBtn')?.addEventListener('click', () => {
      const ref = $('p2pSellRefCode')?.textContent || '';
      if (ref) {
        navigator.clipboard.writeText(ref);
        this.toast('Reference copied', 'ok');
      }
    });

    $('p2pSellOpenDisputeBtn')?.addEventListener('click', () => {
      $('p2pSellDisputeForm')?.classList.toggle('hidden');
    });
    $('p2pSellChatAttachBtn')?.addEventListener('click', () => $('p2pSellChatAttachment')?.click());
    $('p2pSellChatAttachment')?.addEventListener('change', () => this.updateP2pChatAttachHint('sell'));
    $('p2pSellChatForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.sendP2pChatMessage('sell');
    });
    $('p2pSellDisputeForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitP2pDispute('sell');
    });
  },

  openP2pSellModal(listing) {
    this._p2pSellListing = listing;
    this._p2pSellOrder = null;
    const modal = $('p2pSellModal');
    if (!modal) return;

    $('p2pSellStepAmount')?.classList.remove('hidden');
    $('p2pSellStepWaiting')?.classList.add('hidden');
    $('p2pSellStepDone')?.classList.add('hidden');
    $('p2pSellEscrowPanel')?.classList.add('hidden');
    $('p2pSellConfirmMmkBtn')?.classList.remove('hidden');
    $('p2pSellCancelBtn')?.classList.remove('hidden');

    const rate = Number(listing.price_mmk_per_usdt) || 0;
    $('p2pSellModalTitle').textContent = `Sell USDT — ${listing.name}`;
    $('p2pSellMerchantSummary').textContent =
      `${listing.name} · ${listing.network} · ${listing.price_mmk_formatted || (rate + ' MMK')} per USDT`;
    $('p2pSellRateBanner').textContent = `Rate: ${Math.round(rate).toLocaleString()} MMK / USDT`;
    $('p2pSellUsdtLimits').textContent = `Limits: ${listing.limits_formatted || `$${listing.min_deposit} – $${listing.max_deposit} USDT`}`;

    const methodSelect = $('p2pSellPaymentMethod');
    if (methodSelect) {
      const methods = listing.payment_methods || ['KPay', 'WavePay', 'KBZ Bank'];
      methodSelect.innerHTML = methods.map((m) => `<option value="${m}">${m}</option>`).join('');
    }

    if ($('p2pSellAmountUsdt')) $('p2pSellAmountUsdt').value = String(listing.min_deposit || 10);
    if ($('p2pSellAccountName')) $('p2pSellAccountName').value = '';
    if ($('p2pSellAccountNumber')) $('p2pSellAccountNumber').value = '';
    if ($('p2pSellBankName')) $('p2pSellBankName').value = '';
    this.updateP2pSellBankField();
    this.updateP2pSellPreviews();

    modal.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  closeP2pSellModal() {
    this.stopP2pTradePolling();
    $('p2pSellModal')?.classList.add('hidden');
    document.body.classList.remove('sidebar-scroll-lock');
    this.loadP2pActiveOrders();
  },

  updateP2pSellBankField() {
    const method = $('p2pSellPaymentMethod')?.value || '';
    const bankField = $('p2pSellBankNameField');
    const isBank = /bank/i.test(method);
    if (bankField) bankField.classList.toggle('hidden', !isBank);
  },

  updateP2pSellPreviews() {
    if (!this._p2pSellListing) return;
    const rate = Number(this._p2pSellListing.price_mmk_per_usdt) || 0;
    const usdt = parseFloat($('p2pSellAmountUsdt')?.value);
    const mmkEl = $('p2pSellMmkPreview');
    const escrowEl = $('p2pSellEscrowPreview');
    if (!Number.isFinite(usdt) || usdt <= 0 || !rate) {
      if (mmkEl) mmkEl.textContent = '—';
      if (escrowEl) escrowEl.textContent = '—';
      return;
    }
    if (mmkEl) mmkEl.textContent = `${Math.round(usdt * rate).toLocaleString()} MMK`;
    if (escrowEl) escrowEl.textContent = `${usdt.toFixed(2)} USDT`;
  },

  renderP2pSellWaitingStep(data) {
    const order = data.order;
    const fee = data.fee || {};
    this._p2pSellOrder = order;
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const acct = order.user_payment_account || {};
    $('p2pSellOrderSummary').innerHTML = `
      <div class="p2p-buy-summary-row"><span>Buyer</span><strong>${esc(order.seller_name || this._p2pSellListing?.name)}</strong></div>
      <div class="p2p-buy-summary-row"><span>USDT escrowed</span><strong>${Number(order.amount_usdt).toFixed(2)} USDT</strong></div>
      <div class="p2p-buy-summary-row"><span>You receive (MMK)</span><strong>${Math.round(order.amount_mmk).toLocaleString()} MMK</strong></div>
      <div class="p2p-buy-summary-row"><span>Receive via</span><strong>${esc(order.payment_method)}</strong></div>
      <div class="p2p-buy-summary-row"><span>Your account</span><strong>${esc(acct.account_name)} / ${esc(acct.account_number)}</strong></div>
      <div class="p2p-buy-summary-row"><span>Order ref</span><strong>${esc(order.ref_code)}</strong></div>
      <div class="p2p-buy-summary-row p2p-fee-note-row"><span>Platform fee (${fee.fee_percent || 1}%) deducted from escrow on release — you receive full MMK externally.</span></div>
    `;
    $('p2pSellStepAmount')?.classList.add('hidden');
    $('p2pSellStepWaiting')?.classList.remove('hidden');
    $('p2pSellStepDone')?.classList.add('hidden');
    $('p2pSellConfirmMmkBtn')?.classList.remove('hidden');
    $('p2pSellCancelBtn')?.classList.remove('hidden');
    this.syncP2pEscrowStepperUi(order.status || 'pending_merchant_mmk', { sell: true });
    if (data.user) {
      this.renderWalletBalances(data.user);
    } else {
      this.loadWallet();
    }
    this.setupP2pTradePanel('sell', order);
  },

  async submitP2pSellOrder() {
    if (!this._p2pSellListing) return;
    const amountUsdt = parseFloat($('p2pSellAmountUsdt')?.value);
    const paymentMethod = $('p2pSellPaymentMethod')?.value;
    const accountName = $('p2pSellAccountName')?.value?.trim();
    const accountNumber = $('p2pSellAccountNumber')?.value?.trim();
    const bankName = $('p2pSellBankName')?.value?.trim();

    if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) {
      this.toast('Enter a valid USDT amount', 'error');
      return;
    }
    if (!accountName || !accountNumber) {
      this.toast('Enter your MMK receiving account details', 'error');
      return;
    }

    const btn = $('p2pSellContinueBtn');
    if (btn) btn.disabled = true;
    try {
      const data = await (this.p2pApi()?.createSellOrder
        ? this.p2pApi().createSellOrder({
          ad_id: this._p2pSellListing.id,
          amount_usdt: amountUsdt,
          payment_method: paymentMethod,
          account_name: accountName,
          account_number: accountNumber,
          bank_name: bankName || undefined,
        })
        : Auth.api('POST', '/api/p2p/sell-orders', {
          ad_id: this._p2pSellListing.id,
          amount_usdt: amountUsdt,
          payment_method: paymentMethod,
          account_name: accountName,
          account_number: accountNumber,
          bank_name: bankName || undefined,
        }, { sensitive: true }));
      this.renderP2pSellWaitingStep(data);
      this.toast(data.message || 'USDT escrowed — waiting for buyer MMK', 'ok');
      this.refreshP2pWalletState();
      this.loadP2pActiveOrders();
    } catch (err) {
      if (this.handleP2pKycError(err)) return;
      this.toast(err.message || 'Failed to create sell order', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  async confirmP2pSellMmkAndRelease() {
    if (!this._p2pSellOrder?.id) return;
    if (!confirm('Confirm you have received the MMK payment? This will release your escrowed USDT to the buyer.')) return;
    const btn = $('p2pSellConfirmMmkBtn');
    if (btn) btn.disabled = true;
    try {
      const data = await (this.p2pApi()?.confirmSellMmkAndRelease
        ? this.p2pApi().confirmSellMmkAndRelease(this._p2pSellOrder.id)
        : Auth.api('POST', `/api/p2p/sell-orders/${this._p2pSellOrder.id}/confirm-mmk-and-release`, null, { sensitive: true }));
      this.stopP2pTradePolling();
      $('p2pSellStepWaiting')?.classList.add('hidden');
      $('p2pSellStepDone')?.classList.remove('hidden');
      $('p2pSellConfirmMmkBtn')?.classList.add('hidden');
      $('p2pSellCancelBtn')?.classList.add('hidden');
      $('p2pSellRefCode').textContent = data.order?.ref_code || this._p2pSellOrder.ref_code;
      $('p2pSellDoneMessage').textContent = data.message || 'USDT Released — escrow sent to buyer wallet.';
      $('p2pSellEscrowPanel')?.classList.remove('hidden');
      this.updateP2pEscrowStepper('p2pSellEscrowStepper', 'released');
      this.toast('USDT Released from escrow', 'ok');
      this.log(`P2P sell order ${data.order?.ref_code} completed`, 'ok');
      this.loadP2pActiveOrders();
      this.refreshP2pWalletState();
    } catch (err) {
      this.toast(err.message || 'Failed to release escrow', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  async cancelP2pSellOrder() {
    if (!this._p2pSellOrder?.id) return;
    if (!confirm('Cancel this order and refund escrowed USDT to your wallet?')) return;
    const btn = $('p2pSellCancelBtn');
    if (btn) btn.disabled = true;
    try {
      const data = await (this.p2pApi()?.cancelSellOrder
        ? this.p2pApi().cancelSellOrder(this._p2pSellOrder.id)
        : Auth.api('POST', `/api/p2p/sell-orders/${this._p2pSellOrder.id}/cancel`, null, { sensitive: true }));
      this.toast(data.message || 'Order cancelled', 'ok');
      this.closeP2pSellModal();
      this.refreshP2pWalletState();
      this.loadP2pActiveOrders();
    } catch (err) {
      this.toast(err.message || 'Failed to cancel order', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  bindP2pBuyModal() {
    if (!document.getElementById('p2pBuyModal')) return;
    this._p2pBuyListing = null;
    this._p2pBuyOrder = null;

    $('p2pBuyModalClose')?.addEventListener('click', () => this.closeP2pBuyModal());
    $('p2pBuyDoneCloseBtn')?.addEventListener('click', () => this.closeP2pBuyModal());
    $('p2pBuyModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'p2pBuyModal') this.closeP2pBuyModal();
    });

    $('p2pBuyAmountUsdt')?.addEventListener('input', () => this.updateP2pExternalMmkDisplay());
    $('p2pBuyPaymentMethod')?.addEventListener('change', () => this.updateP2pConfirmButtonLabel());
    $('p2pBuyContinueBtn')?.addEventListener('click', () => this.submitP2pBuyOrder());
    $('p2pBuyConfirmTransferBtn')?.addEventListener('click', () => this.confirmP2pBuyTransfer());
    $('p2pBuyPaymentProofFile')?.addEventListener('change', () => this.previewP2pBuyPaymentProofFile());
    $('p2pBuyReleaseBtn')?.addEventListener('click', () => this.promptP2pBuyReleaseConfirm());
    $('p2pBuyViewReceiptBtn')?.addEventListener('click', () => this.viewP2pOrderPaymentProof(this._p2pBuyOrder));
    $('p2pBuySellerDisputeBtn')?.addEventListener('click', () => this.openP2pSellerDisputeModal(this._p2pBuyOrder));
    $('p2pReleaseConfirmYes')?.addEventListener('click', () => this.executeP2pBuyRelease());
    $('p2pReleaseConfirmCancel')?.addEventListener('click', () => this.closeP2pReleaseConfirmModal());
    $('p2pReleaseConfirmModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'p2pReleaseConfirmModal') this.closeP2pReleaseConfirmModal();
    });
    $('p2pSellerDisputeClose')?.addEventListener('click', () => this.closeP2pSellerDisputeModal());
    $('p2pSellerDisputeModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'p2pSellerDisputeModal') this.closeP2pSellerDisputeModal();
    });
    $('p2pSellerDisputeForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitP2pSellerDispute();
    });
    $('p2pBuyCopyRefBtn')?.addEventListener('click', () => {
      const ref = $('p2pBuyRefCode')?.textContent || '';
      if (ref) {
        navigator.clipboard.writeText(ref);
        this.toast('Reference copied', 'ok');
      }
    });

    $('p2pBuyPaymentDetails')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-copy-p2p]');
      if (!btn) return;
      const text = btn.dataset.copyP2p || '';
      if (text) {
        navigator.clipboard.writeText(text);
        this.toast('Copied to clipboard', 'ok');
      }
    });

    $('p2pBuyOpenDisputeBtn')?.addEventListener('click', () => {
      $('p2pBuyDisputeForm')?.classList.toggle('hidden');
    });
    $('p2pBuyChatAttachBtn')?.addEventListener('click', () => $('p2pBuyChatAttachment')?.click());
    $('p2pBuyChatAttachment')?.addEventListener('change', () => this.updateP2pChatAttachHint('buy'));
    $('p2pBuyChatForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.sendP2pChatMessage('buy');
    });
    $('p2pBuyDisputeForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitP2pDispute('buy');
    });
  },

  openP2pBuyModal(listing) {
    this._p2pBuyListing = listing;
    this._p2pBuyOrder = null;
    const modal = $('p2pBuyModal');
    if (!modal) return;

    $('p2pBuyStepAmount')?.classList.remove('hidden');
    $('p2pBuyStepPayment')?.classList.add('hidden');
    $('p2pBuyStepDone')?.classList.add('hidden');
    $('p2pBuyEscrowPanel')?.classList.add('hidden');
    $('p2pBuyConfirmTransferBtn')?.classList.remove('hidden');
    this.resetP2pBuyPaymentProofState();
    $('p2pBuyPaymentProofInline')?.classList.remove('hidden');
    $('p2pBuyPaymentProofView')?.classList.add('hidden');

    const rate = Number(listing.price_mmk_per_usdt) || 0;
    $('p2pBuyModalTitle').textContent = `Buy USDT — ${listing.name}`;
    $('p2pBuyMerchantSummary').textContent =
      `${listing.name} · ${listing.network} · ${listing.price_mmk_formatted || (rate + ' MMK')} per USDT`;
    $('p2pBuyRateBanner').textContent = `Rate: ${Math.round(rate).toLocaleString()} MMK / USDT`;
    $('p2pBuyUsdtLimits').textContent = `Limits: ${listing.limits_formatted || `$${listing.min_deposit} – $${listing.max_deposit} USDT`}`;

    const methodSelect = $('p2pBuyPaymentMethod');
    if (methodSelect) {
      const methods = listing.payment_methods || ['KPay', 'WavePay', 'Bank Transfer'];
      methodSelect.innerHTML = methods.map((m) => `<option value="${m}">${m}</option>`).join('');
    }

    if ($('p2pBuyAmountUsdt')) $('p2pBuyAmountUsdt').value = String(listing.min_order_usdt || listing.min_deposit || 5);
    this.updateP2pExternalMmkDisplay();
    this.updateP2pConfirmButtonLabel();

    modal.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  closeP2pBuyModal() {
    this.stopP2pTradePolling();
    $('p2pBuyModal')?.classList.add('hidden');
    document.body.classList.remove('sidebar-scroll-lock');
    this.loadP2pActiveOrders();
  },

  calcP2pFeeBreakdown(amountUsdt) {
    const grossAmount = Math.round((parseFloat(amountUsdt) || 0) * 100) / 100;
    const feePercent = Number(this._p2pFeeInfo?.p2p_seller_fee_percent ?? 1);
    const platformFee = Math.round(grossAmount * feePercent) / 100;
    const buyerReceives = Math.round((grossAmount - platformFee) * 100) / 100;
    return {
      amount_usdt: grossAmount,
      gross_amount_usdt: grossAmount,
      buyer_receives_usdt: buyerReceives,
      fee_percent: feePercent,
      platform_fee_usdt: platformFee,
      seller_total_usdt: grossAmount,
      net_usdt_to_buyer: buyerReceives,
      seller_fee_label: platformFee > 0
        ? `Platform Fee: ${platformFee.toFixed(2)} USDT (${feePercent}% deducted from seller escrow upon release)`
        : '0% Platform Fee',
      buyer_fee_label: this._p2pFeeInfo?.buyer_fee_label || '0% Fee for Buyers',
      buyer_fee_note: this._p2pFeeInfo?.buyer_fee_note
        || '0% Fee for Buyers. Platform fee (if any) is deducted from seller escrow upon release.',
    };
  },

  updateP2pFeePreview() {
    const usdt = parseFloat($('p2pBuyAmountUsdt')?.value);
    const netEl = $('p2pBuyNetUsdtPreview');
    const hintEl = $('p2pBuySellerFeeHint');
    if (!netEl) return;
    const feeNote = this._p2pFeeInfo?.buyer_fee_note || '0% Fee for Buyers. Seller pays platform fee upon release.';
    if (!Number.isFinite(usdt) || usdt <= 0) {
      netEl.textContent = '—';
      if (hintEl) hintEl.textContent = feeNote;
      return;
    }
    const fee = this.calcP2pFeeBreakdown(usdt);
    netEl.textContent = `${fee.buyer_receives_usdt.toFixed(2)} USDT`;
    if (hintEl) {
      hintEl.textContent = fee.platform_fee_usdt > 0
        ? `${feeNote} (${fee.platform_fee_usdt.toFixed(2)} USDT platform fee deducted from seller escrow)`
        : feeNote;
    }
  },

  updateP2pExternalMmkDisplay() {
    if (!this._p2pBuyListing) return;
    const rate = Number(this._p2pBuyListing.price_mmk_per_usdt) || 0;
    const usdt = parseFloat($('p2pBuyAmountUsdt')?.value);
    const el = $('p2pBuyExternalMmkAmount');
    if (!el) return;
    if (!Number.isFinite(usdt) || usdt <= 0 || !rate) {
      el.textContent = '—';
      this.updateP2pFeePreview();
      return;
    }
    el.textContent = `${Math.round(usdt * rate).toLocaleString()} MMK (external)`;
    this.updateP2pFeePreview();
  },

  updateP2pConfirmButtonLabel(paymentMethod) {
    const btn = $('p2pBuyConfirmTransferBtn');
    if (!btn) return;
    const method = paymentMethod || $('p2pBuyPaymentMethod')?.value || 'KPay/Bank';
    btn.textContent = `I Have Transferred via ${method}`;
  },

  renderP2pBuyPaymentStep(data) {
    const order = data.order;
    const account = data.payment_account;
    const fee = data.fee || this.calcP2pFeeBreakdown(order.amount_usdt);
    this._p2pBuyOrder = order;

    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const buyerReceives = fee.buyer_receives_usdt ?? fee.net_usdt_to_buyer ?? Number(order.amount_usdt);
    const feeNote = fee.buyer_fee_note || '0% Fee for Buyers. Seller pays platform fee upon release.';
    $('p2pBuyOrderSummary').innerHTML = `
      <div class="p2p-buy-summary-row"><span>Seller</span><strong>${esc(order.seller_name || this._p2pBuyListing?.name)}</strong></div>
      <div class="p2p-buy-summary-row"><span>You receive</span><strong>${buyerReceives.toFixed(2)} USDT</strong></div>
      <div class="p2p-buy-summary-row p2p-fee-note-row"><span colspan="2">${esc(feeNote)}</span></div>
      <div class="p2p-buy-summary-row"><span>External payment</span><strong>${Math.round(order.amount_mmk).toLocaleString()} MMK</strong></div>
      <div class="p2p-buy-summary-row"><span>Pay via</span><strong>${esc(order.payment_method)}</strong></div>
      <div class="p2p-buy-summary-row"><span>Order ref</span><strong>${esc(order.ref_code)}</strong></div>
    `;

    if (!account?.account_number) {
      $('p2pBuyPaymentDetails').innerHTML = '<p class="hint">Seller payment details unavailable — contact support with your order ref.</p>';
    } else {
      const bankLine = account.bank_name
        ? `<div class="p2p-pay-account-row"><span>Bank</span><strong>${esc(account.bank_name)}</strong></div>`
        : '';

      $('p2pBuyPaymentDetails').innerHTML = `
        <div class="p2p-pay-account-card">
          <h5>${esc(account.method)} Account</h5>
          ${bankLine}
          <div class="p2p-pay-account-row">
            <span>Account Name</span>
            <strong>${esc(account.account_name)}</strong>
          </div>
          <div class="p2p-pay-account-row">
            <span>Account Number</span>
            <strong>${esc(account.account_number)}</strong>
          </div>
          <div style="display:flex;gap:0.5rem;margin-top:0.65rem;flex-wrap:wrap">
            <button type="button" class="btn btn-secondary btn-sm" data-copy-p2p="${esc(account.account_name)}">Copy Name</button>
            <button type="button" class="btn btn-secondary btn-sm" data-copy-p2p="${esc(account.account_number)}">Copy Number</button>
          </div>
        </div>
      `;
    }

    $('p2pBuyStepAmount')?.classList.add('hidden');
    $('p2pBuyStepPayment')?.classList.remove('hidden');
    $('p2pBuyStepDone')?.classList.add('hidden');
    $('p2pBuyConfirmTransferBtn')?.classList.remove('hidden');
    this.resetP2pBuyPaymentProofState();
    $('p2pBuyPaymentProofInline')?.classList.remove('hidden');
    $('p2pBuyPaymentProofView')?.classList.add('hidden');
    this.updateP2pConfirmButtonLabel(order.payment_method);
    if ($('p2pBuyPaymentHeading')) {
      $('p2pBuyPaymentHeading').textContent = `Send ${Math.round(order.amount_mmk).toLocaleString()} MMK via ${order.payment_method}`;
    }
    this.syncP2pEscrowStepperUi(order.status || 'pending_payment', { buy: true });
    this.setupP2pTradePanel('buy', order);
  },

  async submitP2pBuyOrder() {
    if (!this._p2pBuyListing) return;
    const amountUsdt = parseFloat($('p2pBuyAmountUsdt')?.value);
    const paymentMethod = $('p2pBuyPaymentMethod')?.value;

    if (!Number.isFinite(amountUsdt) || amountUsdt <= 0) {
      this.toast('Enter a valid USDT amount', 'error');
      return;
    }

    const btn = $('p2pBuyContinueBtn');
    if (btn) btn.disabled = true;
    try {
      const data = await (this.p2pApi()?.createBuyOrder
        ? this.p2pApi().createBuyOrder({
          ad_id: this._p2pBuyListing.id,
          amount_usdt: amountUsdt,
          payment_method: paymentMethod,
        })
        : Auth.api('POST', '/api/p2p/buy-orders', {
          ad_id: this._p2pBuyListing.id,
          amount_usdt: amountUsdt,
          payment_method: paymentMethod,
        }, { sensitive: true }));
      this.renderP2pBuyPaymentStep(data);
      this.toast('Order created — pay the seller externally via ' + (paymentMethod || 'KPay/Bank'), 'ok');
      this.loadP2pActiveOrders();
    } catch (err) {
      if (this.handleP2pKycError(err)) return;
      this.toast(err.message || 'Failed to create order', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  async confirmP2pBuyTransfer() {
    await this.submitP2pBuyPaymentProof();
  },

  resetP2pBuyPaymentProofState() {
    this._p2pBuyPaymentProofFile = null;
    this._p2pBuyPaymentProofBase64 = null;
    if ($('p2pBuyPaymentProofFile')) $('p2pBuyPaymentProofFile').value = '';
    if ($('p2pBuyPaymentTxRef')) $('p2pBuyPaymentTxRef').value = '';
    $('p2pBuyPaymentProofPreview')?.classList.add('hidden');
    const previewImg = $('p2pBuyPaymentProofPreviewImg');
    if (previewImg?._objectUrl) {
      URL.revokeObjectURL(previewImg._objectUrl);
      previewImg._objectUrl = null;
    }
    if (previewImg) {
      previewImg.src = '';
      previewImg.classList.add('hidden');
    }
    if ($('p2pBuyPaymentProofPreviewName')) $('p2pBuyPaymentProofPreviewName').textContent = '';
  },

  previewP2pBuyPaymentProofFile() {
    const input = $('p2pBuyPaymentProofFile');
    const file = input?.files?.[0];
    const previewWrap = $('p2pBuyPaymentProofPreview');
    const previewImg = $('p2pBuyPaymentProofPreviewImg');
    const previewName = $('p2pBuyPaymentProofPreviewName');

    if (!file) {
      this.resetP2pBuyPaymentProofState();
      return;
    }

    this._p2pBuyPaymentProofFile = file;
    previewWrap?.classList.remove('hidden');
    if (previewName) previewName.textContent = file.name;

    if (previewImg?._objectUrl) {
      URL.revokeObjectURL(previewImg._objectUrl);
      previewImg._objectUrl = null;
    }

    const reader = new FileReader();
    reader.onload = () => {
      this._p2pBuyPaymentProofBase64 = reader.result;
      if (previewImg && String(reader.result).startsWith('data:image/')) {
        previewImg.src = reader.result;
        previewImg.classList.remove('hidden');
      } else if (previewImg) {
        previewImg.classList.add('hidden');
      }
    };
    reader.onerror = () => {
      this.toast('Could not read the selected image', 'error');
    };
    reader.readAsDataURL(file);
  },

  renderP2pPaymentProofHtml(order, { allowView = true } = {}) {
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const proofUrl = order.payment_proof_url || order.paymentProofUrl || order.payment_proof_path;
    const txRef = order.payment_tx_ref;
    if (!proofUrl && !txRef) {
      return '<p class="hint">No payment proof uploaded yet.</p>';
    }
    const isVideo = /\.(mp4|webm|mov|avi)(\?|$)/i.test(proofUrl || '') || String(order.payment_proof_mime_type || '').startsWith('video/');
    const proofBlock = proofUrl
      ? (allowView
        ? `<button type="button" class="p2p-proof-thumb-btn" data-p2p-proof-src="${esc(proofUrl)}" data-p2p-proof-type="${isVideo ? 'video' : 'image'}">
            ${isVideo
              ? `<span class="hint">Video receipt — click to view</span>`
              : `<img src="${esc(proofUrl)}" alt="Payment proof" onerror="this.replaceWith(document.createTextNode('View payment proof'))">`}
          </button>`
        : `<a href="${esc(proofUrl)}" target="_blank" rel="noopener">View payment proof</a>`)
      : '';
    const txBlock = txRef ? `<p class="hint" style="margin:0.35rem 0 0"><strong>TxRef:</strong> ${esc(txRef)}</p>` : '';
    return `${proofBlock}${txBlock}`;
  },

  bindP2pPaymentProofViewers(root) {
    (root || document).querySelectorAll('[data-p2p-proof-src]').forEach((btn) => {
      if (btn.dataset.boundProof) return;
      btn.dataset.boundProof = '1';
      btn.addEventListener('click', () => {
        const src = btn.dataset.p2pProofSrc;
        const type = btn.dataset.p2pProofType || 'image';
        if (src) this.openProofLightbox(src, 'Payment proof', type);
      });
    });
  },

  async submitP2pBuyPaymentProof() {
    if (!this._p2pBuyOrder?.id) {
      this.toast('Create an order first', 'error');
      return;
    }
    if (this._p2pBuyOrder.status !== 'pending_payment') {
      this.toast('Payment has already been confirmed for this order', 'error');
      return;
    }

    const fileInput = $('p2pBuyPaymentProofFile');
    const file = this._p2pBuyPaymentProofFile || fileInput?.files?.[0];
    const base64 = this._p2pBuyPaymentProofBase64;

    if (!file && !base64) {
      this.toast('Upload a payment receipt screenshot before confirming transfer', 'error');
      fileInput?.focus();
      return;
    }

    const btn = $('p2pBuyConfirmTransferBtn');
    const prevLabel = btn?.textContent;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Submitting…';
    }

    try {
      const txRef = $('p2pBuyPaymentTxRef')?.value?.trim();
      let data;

      if (file) {
        const formData = new FormData();
        formData.append('proof', file, file.name || 'receipt.jpg');
        if (txRef) formData.append('tx_ref', txRef);
        data = await (this.p2pApi()?.confirmBuyTransferForm
          ? this.p2pApi().confirmBuyTransferForm(this._p2pBuyOrder.id, formData)
          : Auth.apiForm(
            `/api/p2p/buy-orders/${this._p2pBuyOrder.id}/confirm-transfer`,
            formData,
            { sensitive: true }
          ));
      } else {
        data = await (this.p2pApi()?.confirmBuyTransfer
          ? this.p2pApi().confirmBuyTransfer(this._p2pBuyOrder.id, {
            proof_base64: base64,
            proof_filename: file?.name || 'receipt.jpg',
            tx_ref: txRef || undefined,
          })
          : Auth.api('POST', `/api/p2p/buy-orders/${this._p2pBuyOrder.id}/confirm-transfer`, {
            proof_base64: base64,
            proof_filename: file?.name || 'receipt.jpg',
            tx_ref: txRef || undefined,
          }, { sensitive: true }));
      }

      this._p2pBuyOrder = { ...this._p2pBuyOrder, ...(data.order || {}), status: data.order?.status || 'pending_seller_release' };
      this.resetP2pBuyPaymentProofState();
      this.renderP2pBuyPendingReleaseStep(this._p2pBuyOrder);
      this.toast(data.message || 'Payment Sent — waiting for seller to release USDT from escrow', 'ok');
      this.log(`P2P buy order ${data.order?.ref_code} — Payment Sent`, 'ok');
      this.loadP2pActiveOrders();
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      this.toast(err.message || 'Failed to confirm transfer', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevLabel || 'I Have Transferred via KPay/Bank';
        this.updateP2pConfirmButtonLabel(this._p2pBuyOrder?.payment_method);
      }
    }
  },

  updateP2pChatAttachHint(orderType) {
    const prefix = orderType === 'sell' ? 'p2pSell' : 'p2pBuy';
    const fileInput = $(`${prefix}ChatAttachment`);
    const hint = $(`${prefix}ChatAttachHint`);
    const file = fileInput?.files?.[0];
    if (!hint) return;
    if (!file) {
      hint.classList.add('hidden');
      hint.textContent = '';
      return;
    }
    hint.classList.remove('hidden');
    hint.textContent = `Attached: ${file.name} — click Send to share in chat`;
  },

  async loadP2pPage(opts = {}) {
    if (!Auth.isLoggedIn()) {
      $('p2pActiveOrdersSection')?.classList.add('hidden');
      $('p2pMyAdsSection')?.classList.add('hidden');
      const el = $('p2pMarketList');
      if (el) el.innerHTML = '<p class="hint">Log in to view P2P market.</p>';
      return;
    }
    const force = Boolean(opts && opts.force);
    if (!force && this._isFresh('p2p')) return;
    await Promise.all([
      this.loadP2pActiveOrders(),
      this.loadP2pMarket(),
      this.loadMyP2pAds(),
      this.loadKycStatus({ force: false }),
    ]);
    this._markFetched('p2p');
  },

  async loadP2pMarket() {
    const el = $('p2pMarketList');
    if (!el || !Auth.isLoggedIn()) {
      if (el) el.innerHTML = '<p class="hint">Log in to view P2P market.</p>';
      return;
    }
    const side = this._p2pTab === 'sell' ? 'buy' : 'sell';
    const network = $('p2pNetworkFilter')?.value || '';
    try {
      const qs = new URLSearchParams({ side });
      if (network) qs.set('network', network);
      const data = await (this.p2pApi()?.getMarket
        ? this.p2pApi().getMarket({ side, network: network || undefined })
        : Auth.api('GET', `/api/p2p/market?${qs.toString()}`));
      const listings = data.listings || [];
      this._p2pListings = listings;
      if (data.fee_info) {
        this._p2pFeeInfo = data.fee_info;
        const badge = $('p2pBuyerFeeBadge');
        if (badge) badge.textContent = data.fee_info.buyer_fee_note || data.fee_info.buyer_fee_label || '0% Fee for Buyers';
      }
      const tabLabel = this._p2pTab === 'buy' ? 'Buy USDT' : 'Sell USDT';
      const actionLabel = this._p2pTab === 'buy' ? 'Buy USDT' : 'Sell USDT';
      const emptyMsg = this._p2pTab === 'buy'
        ? 'No users selling USDT right now. Post a sell ad or check back later.'
        : 'No buyers available right now. Post a buy ad or check back later.';
      if (!listings.length) {
        el.innerHTML = `<p class="hint">${emptyMsg}</p>`;
        return;
      }
      const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      el.innerHTML = listings.map((l) => `
        <article class="p2p-order-card">
          <div class="p2p-order-main">
            <h3>${esc(l.user_name || l.name)}${l.is_kyc_verified ? ' <span class="p2p-verified-badge" title="KYC Verified">🛡 Verified</span>' : ''} <span class="p2p-network-badge">${esc(l.network)}</span></h3>
            <div class="p2p-order-price">${esc(l.price_mmk_formatted)} <small style="font-weight:500;color:var(--text-secondary)">/ USDT</small></div>
            <div class="p2p-order-meta">
              <span>Limits: <strong>${esc(l.limits_formatted)}</strong></span>
              <span>Available: <strong style="color:#4ade80">${esc(l.liquidity_formatted || (Number(l.available_volume_usdt || 0).toFixed(2) + ' USDT'))}</strong></span>
            </div>
            <div class="p2p-pay-methods">
              ${(l.payment_methods || []).map((m) => `<span class="p2p-pay-badge">${esc(m)}</span>`).join('')}
            </div>
          </div>
          <div class="p2p-order-actions">
            <button type="button" class="btn btn-primary btn-sm" data-p2p-trade="${this._p2pTab}" data-id="${l.id}">${actionLabel}</button>
          </div>
        </article>
      `).join('');
    } catch (err) {
      const msg = String(err.message || 'Failed to load P2P market').replace(/&/g, '&amp;').replace(/</g, '&lt;');
      el.innerHTML = `<p class="hint" style="color:#ef4444">${msg}</p>`;
    }
  },

  formatP2pTimer(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  },

  updateP2pEscrowStepper(hostId, status) {
    const el = typeof hostId === 'string' ? $(hostId) : hostId;
    if (!el || !window.P2pEscrowFlow?.renderP2pEscrowStepperHtml) return;
    el.innerHTML = `<ol class="p2p-escrow-stepper" aria-label="One-way USDT escrow">${window.P2pEscrowFlow.renderP2pEscrowStepperHtml(status)}</ol>`;
  },

  syncP2pEscrowStepperUi(status, { buy = false, sell = false } = {}) {
    if (buy) {
      $('p2pBuyEscrowPanel')?.classList.remove('hidden');
      this.updateP2pEscrowStepper('p2pBuyEscrowStepper', status);
      this.updateP2pEscrowStepper('p2pBuyEscrowStepperDone', status);
    }
    if (sell) {
      $('p2pSellEscrowPanel')?.classList.remove('hidden');
      this.updateP2pEscrowStepper('p2pSellEscrowStepper', status);
    }
  },

  p2pEscrowStepLabel(status) {
    return window.P2pEscrowFlow?.p2pEscrowStepLabel(status) || String(status || 'Unknown');
  },

  parseP2pExpiresMs(expiresAt) {
    if (!expiresAt) return null;
    const iso = String(expiresAt).includes('T') ? expiresAt : `${String(expiresAt).replace(' ', 'T')}Z`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  },

  stopP2pTradePolling() {
    if (this._p2pTimerInterval) {
      clearInterval(this._p2pTimerInterval);
      this._p2pTimerInterval = null;
    }
    if (this._p2pChatInterval) {
      clearInterval(this._p2pChatInterval);
      this._p2pChatInterval = null;
    }
    if (this._p2pStatusPollInterval) {
      clearInterval(this._p2pStatusPollInterval);
      this._p2pStatusPollInterval = null;
    }
    this._p2pActiveTrade = null;
  },

  setupP2pTradePanel(orderType, order) {
    if (!order?.id) return;
    this.stopP2pTradePolling();
    this._p2pActiveTrade = { orderType, orderId: order.id };

    const prefix = orderType === 'sell' ? 'p2pSell' : 'p2pBuy';
    const timerBanner = $(`${prefix}TimerBanner`);
    const timerDisplay = $(`${prefix}TimerDisplay`);
    const disputeBanner = $(`${prefix}DisputeBanner`);
    const openDisputeBtn = $(`${prefix}OpenDisputeBtn`);
    const disputeForm = $(`${prefix}DisputeForm`);
    const confirmBtn = orderType === 'buy' ? $('p2pBuyConfirmTransferBtn') : $('p2pSellConfirmMmkBtn');
    const cancelBtn = orderType === 'sell' ? $('p2pSellCancelBtn') : null;

    const isDisputed = order.is_disputed || order.dispute_status === 'open';
    disputeBanner?.classList.toggle('hidden', !isDisputed);
    disputeForm?.classList.add('hidden');
    openDisputeBtn?.classList.toggle('hidden', isDisputed);
    if (orderType === 'buy') {
      const isMaker = order.role === 'maker' || order.maker_can_release;
      openDisputeBtn?.classList.toggle('hidden', isDisputed || (isMaker && order.status === 'pending_seller_release'));
    }
    if (isDisputed) {
      confirmBtn?.classList.add('hidden');
      cancelBtn?.classList.add('hidden');
      $('p2pBuyReleaseBtn')?.classList.add('hidden');
      $('p2pBuySellerActions')?.classList.add('hidden');
    }

    const showTimer = order.show_timer ?? (
      orderType === 'buy'
        ? order.status === 'pending_payment' && !!order.expires_at
        : order.status === 'pending_merchant_mmk' && !!order.expires_at
    );
    timerBanner?.classList.toggle('hidden', !showTimer);

    const tickTimer = () => {
      let remaining = order.seconds_remaining;
      if (order.expires_at) {
        const ms = this.parseP2pExpiresMs(order.expires_at);
        if (ms) remaining = Math.max(0, Math.floor((ms - Date.now()) / 1000));
      }
      if (timerDisplay) timerDisplay.textContent = this.formatP2pTimer(remaining);
      timerBanner?.classList.toggle('is-urgent', remaining <= 120);
      if (remaining <= 0 && showTimer) {
        this.toast('Order payment window expired — refreshing…', 'error');
        this.loadP2pActiveOrders();
        if (this._p2pActiveTrade?.orderId === order.id) {
          this.resumeP2pOrder(orderType, order.id);
        }
      }
    };
    if (showTimer) {
      tickTimer();
      this._p2pTimerInterval = setInterval(tickTimer, 1000);
    }

    this.loadP2pChatMessages(orderType, order.id);
    this._p2pChatInterval = setInterval(() => {
      if (document.hidden || window.EisyScroll?.isScrolling?.()) return;
      this.loadP2pChatMessages(orderType, order.id, { silent: true });
    }, 8000);

    const shouldPollRelease = orderType === 'buy'
      && order.status === 'pending_seller_release'
      && order.role !== 'maker'
      && !order.maker_can_release;
    if (shouldPollRelease) {
      this._p2pStatusPollInterval = setInterval(async () => {
        if (document.hidden || window.EisyScroll?.isScrolling?.()) return;
        try {
          const data = await (this.p2pApi()?.getActiveOrder
            ? this.p2pApi().getActiveOrder(orderType, order.id)
            : Auth.api('GET', `/api/p2p/active-orders/${orderType}/${order.id}`));
          const fresh = data.order;
          if (!fresh || fresh.status === 'released' || fresh.status === 'completed_by_admin') {
            this.stopP2pTradePolling();
            this._p2pBuyOrder = fresh || order;
            this.refreshP2pWalletState();
            $('p2pBuyStepPayment')?.classList.add('hidden');
            $('p2pBuyStepDone')?.classList.remove('hidden');
            $('p2pBuyRefCode').textContent = fresh?.ref_code || order.ref_code;
            $('p2pBuyDoneMessage').textContent = 'USDT credited to your wallet. Submit a withdrawal request when you want an on-chain payout.';
            this.toast('USDT credited to your wallet', 'ok');
            await this.loadP2pActiveOrders();
          }
        } catch (_) {
          /* ignore transient poll errors */
        }
      }, 12000);
    }
  },

  renderP2pChatMessages(orderType, messages) {
    const el = orderType === 'sell' ? $('p2pSellChatMessages') : $('p2pBuyChatMessages');
    if (!el) return;
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    if (!messages?.length) {
      el.innerHTML = '<p class="hint" style="margin:0">No messages yet — share payment details or receipts here.</p>';
      return;
    }
    el.innerHTML = messages.map((m) => {
      const roleCls = m.sender_role === 'system' ? 'is-system' : m.sender_role === 'admin' ? 'is-admin' : '';
      const isVideo = /\.(mp4|webm|mov|avi)(\?|$)/i.test(m.attachment_path || '');
      const attachment = m.attachment_path
        ? `<div class="p2p-chat-msg-attachment">
            <button type="button" class="p2p-proof-thumb-btn" data-p2p-proof-src="${esc(m.attachment_path)}" data-p2p-proof-type="${isVideo ? 'video' : 'image'}">
              ${isVideo
                ? `<span class="hint">Video attachment — click to view</span>`
                : `<img src="${esc(m.attachment_path)}" alt="Attachment" onerror="this.parentElement.textContent='View attachment'">`}
            </button>
          </div>`
        : '';
      const tx = m.tx_ref ? `<div><small>TxRef: ${esc(m.tx_ref)}</small></div>` : '';
      return `<div class="p2p-chat-msg ${roleCls}"><div class="p2p-chat-msg-meta">${esc(m.sender_name || m.sender_role)} · ${esc(m.created_at || '')}</div><div>${esc(m.message || '')}</div>${tx}${attachment}</div>`;
    }).join('');
    this.bindP2pPaymentProofViewers(el);
    el.scrollTop = el.scrollHeight;
  },

  async loadP2pChatMessages(orderType, orderId, { silent = false } = {}) {
    try {
      const data = await (this.p2pApi()?.getMessages
        ? this.p2pApi().getMessages(orderType, orderId)
        : Auth.api('GET', `/api/p2p/orders/${orderType}/${orderId}/messages`));
      this.renderP2pChatMessages(orderType, data.messages || []);
    } catch (err) {
      if (!silent) console.warn('[p2p chat]', err.message);
    }
  },

  async sendP2pChatMessage(orderType) {
    const prefix = orderType === 'sell' ? 'p2pSell' : 'p2pBuy';
    const order = orderType === 'sell' ? this._p2pSellOrder : this._p2pBuyOrder;
    if (!order?.id) return;
    const input = $(`${prefix}ChatInput`);
    const fileInput = $(`${prefix}ChatAttachment`);
    const text = input?.value?.trim();
    const file = fileInput?.files?.[0];
    if (!text && !file) {
      this.toast('Enter a message or attach a file', 'error');
      return;
    }
    try {
      const formData = new FormData();
      if (text) formData.append('message', text);
      if (file) formData.append('attachment', file);
      await (this.p2pApi()?.postMessageForm
        ? this.p2pApi().postMessageForm(orderType, order.id, formData)
        : Auth.apiForm(`/api/p2p/orders/${orderType}/${order.id}/messages`, formData, { sensitive: true }));
      if (input) input.value = '';
      if (fileInput) fileInput.value = '';
      this.updateP2pChatAttachHint(orderType);
      await this.loadP2pChatMessages(orderType, order.id);
    } catch (err) {
      this.toast(err.message || 'Failed to send message', 'error');
    }
  },

  async submitP2pDispute(orderType) {
    const prefix = orderType === 'sell' ? 'p2pSell' : 'p2pBuy';
    const order = orderType === 'sell' ? this._p2pSellOrder : this._p2pBuyOrder;
    if (!order?.id) return;
    const reason = $(`${prefix}DisputeReason`)?.value?.trim();
    const txRef = $(`${prefix}DisputeTxRef`)?.value?.trim();
    const proofInput = $(`${prefix}DisputeProof`);
    const formData = new FormData();
    if (reason) formData.append('reason', reason);
    if (txRef) formData.append('tx_ref', txRef);
    if (proofInput?.files?.[0]) formData.append('proof', proofInput.files[0]);
    try {
      const data = await (this.p2pApi()?.openDisputeForm
        ? this.p2pApi().openDisputeForm(orderType, order.id, formData)
        : Auth.apiForm(`/api/p2p/orders/${orderType}/${order.id}/dispute`, formData, { sensitive: true }));
      this.toast(data.message || 'Dispute submitted', 'ok');
      if (orderType === 'sell') this._p2pSellOrder = { ...order, ...data.order, is_disputed: true };
      else this._p2pBuyOrder = { ...order, ...data.order, is_disputed: true };
      $(`${prefix}DisputeForm`)?.classList.add('hidden');
      this.setupP2pTradePanel(orderType, orderType === 'sell' ? this._p2pSellOrder : this._p2pBuyOrder);
      await this.loadP2pActiveOrders();
    } catch (err) {
      this.toast(err.message || 'Failed to open dispute', 'error');
    }
  },

  async loadP2pActiveOrders() {
    const section = $('p2pActiveOrdersSection');
    const list = $('p2pActiveOrdersList');
    if (!section || !list) return;

    if (!Auth.isLoggedIn()) {
      section.classList.add('hidden');
      list.innerHTML = '';
      return;
    }

    list.innerHTML = '<p class="hint p2p-active-orders-loading">Loading active orders…</p>';
    section.classList.remove('hidden');

    try {
      const data = await (this.p2pApi()?.getActiveOrders
        ? this.p2pApi().getActiveOrders()
        : Auth.api('GET', '/api/p2p/active-orders'));
      this._p2pActiveOrders = data.orders || [];
      if (!this._p2pActiveOrders.length) {
        section.classList.add('hidden');
        list.innerHTML = '';
        return;
      }
      section.classList.remove('hidden');
      const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      list.innerHTML = this._p2pActiveOrders.map((o) => {
        const amount = Number(o.escrow_amount_usdt ?? o.amount_usdt).toFixed(2);
        const statusClass = o.requires_action ? 'needs-action' : '';
        const badgeClass = o.is_disputed ? 'is-disputed'
          : o.display_status_code === 'PENDING_PAYMENT' ? 'is-pending-payment'
            : o.display_status_code === 'PAYMENT_SENT' ? 'is-payment-sent'
              : o.display_status_code === 'USDT_RELEASED' ? 'is-released'
                : o.display_status_code === 'ESCROWED' ? 'is-escrowed' : '';
        const timerHtml = o.show_timer && o.seconds_remaining != null
          ? `<span class="p2p-active-order-timer">⏱ ${this.formatP2pTimer(o.seconds_remaining)} left</span>`
          : '';
        const isSellerPendingRelease = o.order_type === 'buy'
          && o.role === 'maker'
          && o.status === 'pending_seller_release'
          && !o.is_disputed;
        const proofUrl = o.payment_proof_url || o.paymentProofUrl || o.payment_proof_path;
        let actionsHtml;
        if (isSellerPendingRelease) {
          actionsHtml = `
            <div class="p2p-active-order-actions">
              ${proofUrl ? `<button type="button" class="btn btn-secondary btn-sm" data-p2p-view-receipt data-order-id="${o.id}">View Receipt</button>` : ''}
              <button type="button" class="btn btn-sm btn-reject" data-p2p-seller-dispute data-order-type="buy" data-order-id="${o.id}">Open Dispute</button>
              <button type="button" class="btn btn-sm btn-approve" data-p2p-seller-release data-order-id="${o.id}">Release USDT</button>
            </div>`;
        } else {
          actionsHtml = `<button type="button" class="btn btn-primary btn-sm" data-p2p-reopen-order data-order-type="${esc(o.order_type)}" data-order-id="${o.id}">${esc(o.action_label || 'Resume / View Details')}</button>`;
        }
        return `
          <article class="p2p-active-order-card ${statusClass}">
            <div class="p2p-active-order-main">
              <div class="p2p-active-order-ref">${esc(o.ref_code)} · ${esc(o.counterparty_name || o.seller_name || 'User')}${o.role === 'maker' ? ' (your ad)' : ''}</div>
              <div class="p2p-active-order-amount">${amount} USDT${o.order_type === 'buy' && o.role === 'maker' ? ' to release' : ' escrowed'}</div>
              <div class="p2p-active-order-meta">
                <span class="p2p-active-order-status ${badgeClass}">${esc(o.status_badge || o.display_status)}</span>
                ${timerHtml}
              </div>
            </div>
            ${actionsHtml}
          </article>
        `;
      }).join('');
    } catch (err) {
      console.warn('[p2p active orders]', err.message);
      section.classList.add('hidden');
      list.innerHTML = '';
    }
  },

  async resumeP2pOrder(orderType, orderId) {
    try {
      const data = await (this.p2pApi()?.getActiveOrder
        ? this.p2pApi().getActiveOrder(orderType, orderId)
        : Auth.api('GET', `/api/p2p/active-orders/${orderType}/${orderId}`));
      const order = data.order;
      if (!order) {
        this.toast('This order is no longer active', 'error');
        await this.loadP2pActiveOrders();
        return;
      }
      this.reopenP2pOrder(order);
    } catch (err) {
      this.toast(err.message || 'Failed to load order', 'error');
      await this.loadP2pActiveOrders();
    }
  },

  reopenP2pOrder(order) {
    if (!order) return;
    if (order.order_type === 'sell') {
      this.reopenP2pSellOrder(order);
      return;
    }
    this.reopenP2pBuyOrder(order);
  },

  reopenP2pSellOrder(order) {
    this._p2pSellListing = {
      id: order.ad_id || order.seller_id,
      name: order.seller_name || order.counterparty_name,
      price_mmk_per_usdt: order.price_mmk_per_usdt,
    };
    this._p2pSellOrder = order;
    const modal = $('p2pSellModal');
    if (!modal) return;
    $('p2pSellModalTitle').textContent = `Sell USDT — ${order.seller_name || 'Buyer'}`;
    this.renderP2pSellWaitingStep({ order, fee: order.fee || {} });
    modal.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  reopenP2pBuyOrder(order) {
    this._p2pBuyListing = {
      id: order.ad_id || order.seller_id,
      name: order.seller_name || order.counterparty_name,
      price_mmk_per_usdt: order.price_mmk_per_usdt,
    };
    this._p2pBuyOrder = order;
    const modal = $('p2pBuyModal');
    if (!modal) return;
    const isMaker = order.role === 'maker' || order.maker_can_release;
    $('p2pBuyModalTitle').textContent = isMaker
      ? `Release USDT — ${order.ref_code}`
      : `Buy USDT — ${order.seller_name || order.counterparty_name || 'Seller'}`;

    if (order.status === 'pending_seller_release') {
      this.renderP2pBuyPendingReleaseStep(order);
    } else {
      $('p2pBuyReleaseBtn')?.classList.add('hidden');
      this.renderP2pBuyPaymentStep({
        order,
        payment_account: order.payment_account,
        fee: order.fee || this.calcP2pFeeBreakdown(order.amount_usdt),
      });
    }

    modal.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  renderP2pBuyPendingReleaseStep(order) {
    this._p2pBuyOrder = order;
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const fee = order.fee || this.calcP2pFeeBreakdown(order.amount_usdt);
    const buyerReceives = fee.buyer_receives_usdt ?? Number(order.amount_usdt);
    const isMaker = order.role === 'maker' || order.maker_can_release;
    const counterparty = isMaker ? (order.user_name || 'Buyer') : (order.seller_name || order.counterparty_name || 'Seller');
    $('p2pBuyOrderSummary').innerHTML = `
      <div class="p2p-buy-summary-row"><span>${isMaker ? 'Buyer' : 'Seller'}</span><strong>${esc(counterparty)}</strong></div>
      <div class="p2p-buy-summary-row"><span>${isMaker ? 'Release to buyer' : 'You receive'}</span><strong>${buyerReceives.toFixed(2)} USDT</strong></div>
      <div class="p2p-buy-summary-row"><span>External payment</span><strong>${Math.round(order.amount_mmk).toLocaleString()} MMK</strong></div>
      <div class="p2p-buy-summary-row"><span>Order ref</span><strong>${esc(order.ref_code)}</strong></div>
      <div class="p2p-buy-summary-row"><span>Escrow status</span><strong>${esc(this.p2pEscrowStepLabel(order.status || 'pending_seller_release'))}</strong></div>
    `;
    $('p2pBuyPaymentDetails').innerHTML = isMaker
      ? '<p class="hint">Payment Sent — buyer paid fiat externally. USDT remains in one-way escrow until you release it to the buyer (platform fee deducted from escrow).</p>'
      : '<p class="hint">Payment Sent — your fiat transfer is recorded. Seller USDT stays locked in escrow until they release it to your USDT wallet.</p>';
    const proofView = $('p2pBuyPaymentProofView');
    const proofBody = $('p2pBuyPaymentProofViewBody');
    const hasProof = order.payment_proof_url || order.paymentProofUrl || order.payment_proof_path || order.payment_tx_ref;
    if (proofView && proofBody) {
      if (hasProof) {
        proofView.classList.remove('hidden');
        proofBody.innerHTML = this.renderP2pPaymentProofHtml(order);
        this.bindP2pPaymentProofViewers(proofBody);
      } else {
        proofView.classList.add('hidden');
        proofBody.innerHTML = '';
      }
    }
    this.resetP2pBuyPaymentProofState();
    $('p2pBuyStepAmount')?.classList.add('hidden');
    $('p2pBuyStepPayment')?.classList.remove('hidden');
    $('p2pBuyStepDone')?.classList.add('hidden');
    $('p2pBuyConfirmTransferBtn')?.classList.add('hidden');
    $('p2pBuyPaymentProofInline')?.classList.add('hidden');
    $('p2pBuyReleaseBtn')?.classList.toggle('hidden', !isMaker || order.is_disputed);
    $('p2pBuySellerActions')?.classList.toggle('hidden', !isMaker || order.is_disputed || order.dispute_status === 'open');
    if ($('p2pBuyPaymentHeading')) {
      $('p2pBuyPaymentHeading').textContent = isMaker ? 'Release USDT from escrow' : 'Payment Sent — awaiting release';
    }
    $('p2pBuyTimerBanner')?.classList.add('hidden');
    this.syncP2pEscrowStepperUi(order.status || 'pending_seller_release', { buy: true });
    this.setupP2pTradePanel('buy', order);
  },

  getP2pPaymentProofUrl(order) {
    if (!order) return null;
    return order.payment_proof_url || order.paymentProofUrl || order.payment_proof_path || null;
  },

  viewP2pOrderPaymentProof(order) {
    const proofUrl = this.getP2pPaymentProofUrl(order);
    if (!proofUrl) {
      this.toast('No payment receipt uploaded yet', 'error');
      return;
    }
    const mime = order.payment_proof_mime_type || '';
    const isVideo = mime.startsWith('video/') || /\.(mp4|webm|mov|avi)(\?|$)/i.test(proofUrl);
    const caption = order.payment_tx_ref
      ? `Payment proof · TxRef: ${order.payment_tx_ref}`
      : 'Buyer payment receipt';
    this.openProofLightbox(proofUrl, caption, isVideo ? 'video' : 'image');
  },

  promptP2pBuyReleaseConfirm(orderId) {
    const id = orderId || this._p2pBuyOrder?.id;
    if (!id) return;
    this._p2pReleaseConfirmOrderId = id;
    $('p2pReleaseConfirmModal')?.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  closeP2pReleaseConfirmModal() {
    $('p2pReleaseConfirmModal')?.classList.add('hidden');
    this._p2pReleaseConfirmOrderId = null;
    if (!$('p2pBuyModal')?.classList.contains('hidden') || !$('p2pSellerDisputeModal')?.classList.contains('hidden')) return;
    document.body.classList.remove('sidebar-scroll-lock');
  },

  openP2pSellerDisputeModal(order) {
    if (!order?.id) return;
    this._p2pSellerDisputeOrder = order;
    if ($('p2pSellerDisputeOrderId')) $('p2pSellerDisputeOrderId').value = String(order.id);
    if ($('p2pSellerDisputeOrderType')) $('p2pSellerDisputeOrderType').value = order.order_type || 'buy';
    if ($('p2pSellerDisputeReason')) {
      $('p2pSellerDisputeReason').value = order.role === 'maker'
        ? 'MMK payment not received in my KPay/Bank account — buyer receipt appears invalid.'
        : '';
    }
    if ($('p2pSellerDisputeProof')) $('p2pSellerDisputeProof').value = '';
    if ($('p2pSellerDisputeTitle')) {
      $('p2pSellerDisputeTitle').textContent = `Open Dispute — ${order.ref_code || 'Order'}`;
    }
    $('p2pSellerDisputeModal')?.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  closeP2pSellerDisputeModal() {
    $('p2pSellerDisputeModal')?.classList.add('hidden');
    this._p2pSellerDisputeOrder = null;
    if (!$('p2pBuyModal')?.classList.contains('hidden') || !$('p2pReleaseConfirmModal')?.classList.contains('hidden')) return;
    document.body.classList.remove('sidebar-scroll-lock');
  },

  async submitP2pSellerDispute() {
    const order = this._p2pSellerDisputeOrder;
    const orderType = $('p2pSellerDisputeOrderType')?.value || 'buy';
    const orderId = parseInt($('p2pSellerDisputeOrderId')?.value || order?.id, 10);
    const reason = $('p2pSellerDisputeReason')?.value?.trim();
    if (!orderId || !reason) {
      this.toast('Describe why you are opening this dispute', 'error');
      return;
    }

    const formData = new FormData();
    formData.append('reason', reason);
    const proofFile = $('p2pSellerDisputeProof')?.files?.[0];
    if (proofFile) formData.append('proof', proofFile);

    const btn = $('p2pSellerDisputeForm')?.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    try {
      const data = await (this.p2pApi()?.openDisputeForm
        ? this.p2pApi().openDisputeForm(orderType, orderId, formData)
        : Auth.apiForm(`/api/p2p/orders/${orderType}/${orderId}/dispute`, formData, { sensitive: true }));
      this.toast(data.message || 'Dispute submitted — admin will review', 'ok');
      this.closeP2pSellerDisputeModal();
      if (this._p2pBuyOrder?.id === orderId) {
        this._p2pBuyOrder = { ...this._p2pBuyOrder, ...(data.order || {}), is_disputed: true, dispute_status: 'open' };
        this.renderP2pBuyPendingReleaseStep(this._p2pBuyOrder);
      }
      await this.loadP2pActiveOrders();
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      this.toast(err.message || 'Failed to open dispute', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  },

  async releaseP2pBuyOrderAsMaker() {
    this.promptP2pBuyReleaseConfirm();
  },

  async executeP2pBuyRelease() {
    const orderId = this._p2pReleaseConfirmOrderId || this._p2pBuyOrder?.id;
    if (!orderId) return;

    this.closeP2pReleaseConfirmModal();
    const btn = $('p2pBuyReleaseBtn');
    const cardReleaseBtns = document.querySelectorAll(`[data-p2p-seller-release][data-order-id="${orderId}"]`);
    if (btn) btn.disabled = true;
    cardReleaseBtns.forEach((b) => { b.disabled = true; });

    try {
      const data = await (this.p2pApi()?.releaseBuyOrder
        ? this.p2pApi().releaseBuyOrder(orderId)
        : Auth.api('POST', `/api/p2p/buy-orders/${orderId}/release`, null, { sensitive: true }));
      if (this._p2pBuyOrder?.id === orderId) {
        this.stopP2pTradePolling();
        $('p2pBuyStepPayment')?.classList.add('hidden');
        $('p2pBuyStepDone')?.classList.remove('hidden');
        $('p2pBuyReleaseBtn')?.classList.add('hidden');
        $('p2pBuySellerActions')?.classList.add('hidden');
        $('p2pBuyRefCode').textContent = data.order?.ref_code || this._p2pBuyOrder.ref_code;
        $('p2pBuyDoneMessage').textContent = data.message
          || 'USDT Released — escrow sent to the buyer USDT wallet.';
        this.syncP2pEscrowStepperUi('released', { buy: true });
      }
      this.toast('USDT Released from escrow', 'ok');
      this.loadP2pActiveOrders();
      this.loadMyP2pAds();
      this.refreshP2pWalletState();
    } catch (err) {
      this.toast(err.message || 'Failed to release USDT', 'error');
    } finally {
      if (btn) btn.disabled = false;
      cardReleaseBtns.forEach((b) => { b.disabled = false; });
    }
  },

  bindP2pPostAdModal() {
    if (!document.getElementById('p2pPostAdModal')) return;
    $('p2pPostAdModalClose')?.addEventListener('click', () => this.closePostP2pAdModal());
    $('p2pPostAdModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'p2pPostAdModal') this.closePostP2pAdModal();
    });
    $('p2pAdSide')?.addEventListener('change', () => this.updateP2pAdEscrowHint());
    $('p2pPostAdForm')?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitPostP2pAd();
    });
  },

  updateP2pAdEscrowHint() {
    const hint = $('p2pAdEscrowHint');
    if (hint) {
      hint.textContent = 'This amount is escrowed from your USDT wallet as soon as the ad is posted.';
    }
    if ($('p2pAdSide')) $('p2pAdSide').value = 'sell';
  },

  openPostP2pAdModal() {
    if (!Auth.isLoggedIn()) {
      this.toast('Please log in to post an ad', 'error');
      return;
    }
    if (!this.isKycVerified()) {
      this.promptP2pKycGate();
      return;
    }
    $('p2pPostAdError').textContent = '';
    $('p2pPostAdForm')?.reset();
    if ($('p2pAdMin')) $('p2pAdMin').value = '5';
    if ($('p2pAdMax')) $('p2pAdMax').value = '500';
    this.updateP2pAdEscrowHint();
    $('p2pPostAdModal')?.classList.remove('hidden');
    document.body.classList.add('sidebar-scroll-lock');
  },

  closePostP2pAdModal() {
    $('p2pPostAdModal')?.classList.add('hidden');
    document.body.classList.remove('sidebar-scroll-lock');
  },

  async submitPostP2pAd() {
    const side = 'sell';
    const methods = [...document.querySelectorAll('input[name="p2pAdPayMethod"]:checked')].map((el) => el.value);
    if (!methods.length) {
      $('p2pPostAdError').textContent = 'Select at least one payment method';
      return;
    }
    const body = {
      side,
      network: $('p2pAdNetwork')?.value || 'TRC20',
      price_mmk_per_usdt: parseFloat($('p2pAdRate')?.value),
      total_volume_usdt: parseFloat($('p2pAdVolume')?.value),
      min_order_usdt: parseFloat($('p2pAdMin')?.value || '5'),
      max_order_usdt: parseFloat($('p2pAdMax')?.value || '500'),
      payment_methods: methods,
      kpay_account_name: $('p2pAdKpayName')?.value?.trim(),
      kpay_account_number: $('p2pAdKpayNumber')?.value?.trim(),
      wave_account_name: $('p2pAdWaveName')?.value?.trim(),
      wave_account_number: $('p2pAdWaveNumber')?.value?.trim(),
      kbz_account_name: $('p2pAdKbzName')?.value?.trim(),
      kbz_account_number: $('p2pAdKbzNumber')?.value?.trim(),
    };
    try {
      const data = await (this.p2pApi()?.createAd
        ? this.p2pApi().createAd(body)
        : Auth.api('POST', '/api/p2p/ads', body, { sensitive: true }));
      this.toast(data.message || 'Ad posted', 'ok');
      this.closePostP2pAdModal();
      this.loadP2pPage();
      this.refreshP2pWalletState();
    } catch (err) {
      if ($('p2pPostAdError')) $('p2pPostAdError').textContent = err.message || 'Failed to post ad';
      if (this.handleP2pKycError(err)) return;
    }
  },

  async loadMyP2pAds() {
    const section = $('p2pMyAdsSection');
    const list = $('p2pMyAdsList');
    if (!section || !list || !Auth.isLoggedIn()) {
      section?.classList.add('hidden');
      return;
    }
    try {
      const data = await (this.p2pApi()?.listAds
        ? this.p2pApi().listAds()
        : Auth.api('GET', '/api/p2p/ads'));
      const ads = (data.ads || []).filter((a) => a.status === 'active' || a.status === 'paused');
      if (!ads.length) {
        section.classList.add('hidden');
        return;
      }
      section.classList.remove('hidden');
      const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      list.innerHTML = ads.map((a) => `
        <article class="p2p-order-card">
          <div class="p2p-order-main">
            <h3>${esc(a.side === 'sell' ? 'Sell' : 'Buy')} USDT · ${esc(a.price_mmk_formatted)}</h3>
            <div class="p2p-order-meta">
              <span>Available: <strong>${Number(a.available_volume_usdt).toFixed(2)} / ${Number(a.total_volume_usdt).toFixed(2)} USDT</strong></span>
              <span>Status: <strong>${esc(a.status)}</strong></span>
            </div>
          </div>
          <div class="p2p-order-actions">
            <button type="button" class="btn btn-reject btn-sm" data-cancel-p2p-ad data-id="${a.id}">Cancel Ad</button>
          </div>
        </article>
      `).join('');
    } catch (_) {
      section.classList.add('hidden');
    }
  },

  async cancelP2pAd(adId) {
    if (!confirm('Cancel this ad? Remaining USDT escrow will be refunded for sell ads.')) return;
    try {
      const data = await (this.p2pApi()?.cancelAd
        ? this.p2pApi().cancelAd(adId)
        : Auth.api('POST', `/api/p2p/ads/${adId}/cancel`, null, { sensitive: true }));
      this.toast(data.message || 'Ad cancelled', 'ok');
      this.loadP2pPage();
      this.refreshP2pWalletState();
    } catch (err) {
      this.toast(err.message || 'Failed to cancel ad', 'error');
    }
  },

  async loadDepositFees() {
    if (!Auth.isLoggedIn()) return;
    try {
      const data = await Auth.api('GET', '/api/deposit/fees');
      this.depositFees = data || {};
      this.updateUsdtDepositFeePreview();
      this.updateMmkDepositFeePreview();
    } catch (err) {
      console.warn('[Dashboard] deposit fees:', err.message);
    }
  },

  calculateUsdtDepositFeePreviewClient(amountUsdt) {
    const fees = this.depositFees || this.pricingSettings || {};
    const preview = window.EisyHooks?.depositFees?.calculateUsdtDepositFeePreview
      ? window.EisyHooks.depositFees.calculateUsdtDepositFeePreview(amountUsdt, fees)
      : this.fallbackUsdtDepositFeePreview(amountUsdt);
    if (!preview) return null;
    const min = Number(fees.minimum_usdt_deposit);
    preview.minimum_usdt_deposit = Number.isFinite(min) ? min : null;
    preview.below_minimum = Number.isFinite(min) && min > 0 && preview.amount_usdt + 1e-9 < min;
    return preview;
  },

  fallbackUsdtDepositFeePreview(amountUsdt) {
    const amount = Math.round((Number(amountUsdt) || 0) * 100) / 100;
    if (!(amount > 0)) return null;
    return {
      amount_usdt: amount,
      fee_usdt: 0,
      net_usdt: amount,
      fee_label: 'No service fee',
      invalid_net: false,
    };
  },

  formatDepositUsdt(amount) {
    const value = Number(amount);
    if (!Number.isFinite(value)) return '—';
    return `$${value.toFixed(2)} USDT`;
  },

  depositPreviewText(key, fallback, params) {
    if (typeof t === 'function') {
      const translated = t(key, params);
      if (translated && translated !== key) return translated;
    }
    return fallback;
  },

  calculateMmkDepositFeePreviewClient(amountMmk) {
    const fees = this.depositFees || this.cardPricing?.deposit_fees || this.pricingSettings || {};
    if (window.EisyHooks?.depositFees?.calculateMmkDepositFeePreview) {
      return window.EisyHooks.depositFees.calculateMmkDepositFeePreview(amountMmk, {
        ...fees,
        mmk_to_usd_rate: fees.mmk_to_usd_rate || this.pricingSettings?.mmk_to_usd_rate || 4500,
      });
    }
    const cfg = (window.Eisy && window.Eisy.config) || {};
    const amount = Math.round(Number(amountMmk) || 0);
    if (!(amount > 0)) return null;
    const mode = String(fees.deposit_service_fee_mode || fees.payment_service_fee_mode || 'fixed_plus_percent').toLowerCase();
    const feePercent = Number(fees.deposit_service_fee_percent ?? fees.payment_service_fee_percent ?? cfg.DEFAULT_PAYMENT_SERVICE_FEE_PERCENT ?? 2);
    const rate = Number(fees.mmk_to_usd_rate || this.pricingSettings?.mmk_to_usd_rate || 4500);
    const minimumFee = Math.round(Number(fees.deposit_service_fee_minimum_usdt ?? fees.payment_service_fee_minimum_usdt ?? cfg.DEFAULT_PAYMENT_SERVICE_FEE_MINIMUM_USDT ?? 1) * rate);
    const fixedFee = Math.round(Number(fees.deposit_service_fee_fixed_usdt ?? fees.payment_service_fee_fixed_usdt ?? 0) * rate);
    const percentFee = Math.round(amount * feePercent / 100);
    let fee = 0;
    if (mode === 'off') fee = 0;
    else if (mode === 'percent') fee = percentFee;
    else if (mode === 'fixed') fee = minimumFee;
    else if (mode === 'fixed_plus_percent') fee = Math.max(fixedFee + percentFee, minimumFee);
    else fee = Math.max(percentFee, minimumFee);
    const net = amount - fee;
    let feeLabel = 'No service fee';
    if (fee > 0) {
      if (mode === 'fixed') feeLabel = `fixed ${fee.toLocaleString()} MMK`;
      else if (mode === 'percent') feeLabel = `${feePercent}% (${fee.toLocaleString()} MMK)`;
      else if (percentFee < minimumFee) {
        feeLabel = `min ${minimumFee.toLocaleString()} MMK (${feePercent}% = ${percentFee.toLocaleString()} MMK)`;
      } else feeLabel = `${feePercent}% (${fee.toLocaleString()} MMK)`;
    }
    return {
      amount_mmk: amount,
      fee_mmk: fee,
      net_mmk: net,
      fee_label: feeLabel,
      invalid_net: net <= 0,
    };
  },

  updateUsdtDepositFeePreview() {
    const amount = parseFloat($('usdtAmount')?.value);
    const preview = this.calculateUsdtDepositFeePreviewClient(amount);
    if (window.EisyComponents?.depositFeePreview?.renderUsdtDepositFeePreview) {
      window.EisyComponents.depositFeePreview.renderUsdtDepositFeePreview(preview);
    } else {
      if ($('usdtDepositPreviewGross')) {
        $('usdtDepositPreviewGross').textContent = preview ? this.formatDepositUsdt(preview.amount_usdt) : '—';
      }
      if ($('usdtDepositPreviewFee')) {
        $('usdtDepositPreviewFee').textContent = preview ? this.formatDepositUsdt(preview.fee_usdt) : '—';
      }
      if ($('usdtDepositPreviewFeeLabel')) {
        $('usdtDepositPreviewFeeLabel').textContent = preview?.fee_label || '';
      }
      if ($('usdtDepositPreviewNet')) {
        $('usdtDepositPreviewNet').textContent = preview && !preview.invalid_net
          ? this.formatDepositUsdt(preview.net_usdt)
          : '—';
      }
    }
    this.paintUsdtDepositFeeSummary(preview);
  },

  paintUsdtDepositFeeSummary(preview) {
    const min = Number(preview?.minimum_usdt_deposit ?? this.depositFees?.minimum_usdt_deposit);
    const minHint = $('usdtDepositMinHint');
    if (minHint) {
      minHint.textContent = Number.isFinite(min) && min > 0
        ? this.depositPreviewText(
          'deposit_preview_min_hint',
          `Minimum deposit ${min.toFixed(2)} USDT. Smaller transfers are not credited.`,
          { min: min.toFixed(2) }
        )
        : '';
    }
    const summary = $('usdtDepositPreviewSummary');
    if (!summary) return;
    summary.classList.remove('is-warn');
    if (!preview) {
      summary.textContent = this.depositPreviewText(
        'deposit_preview_empty',
        'Enter the amount you plan to send to see the fee and wallet credit.'
      );
      return;
    }
    const amount = this.formatDepositUsdt(preview.amount_usdt);
    const fee = this.formatDepositUsdt(preview.fee_usdt);
    const net = this.formatDepositUsdt(preview.net_usdt);
    if (preview.below_minimum) {
      summary.classList.add('is-warn');
      summary.textContent = this.depositPreviewText(
        'deposit_preview_below_min',
        `Minimum deposit is ${min.toFixed(2)} USDT. Smaller transfers are not credited.`,
        { min: Number.isFinite(min) ? min.toFixed(2) : '' }
      );
      return;
    }
    if (preview.invalid_net) {
      summary.classList.add('is-warn');
      summary.textContent = this.depositPreviewText(
        'deposit_preview_invalid',
        'The fee uses the whole deposit, so nothing would be credited. Send a larger amount.'
      );
      return;
    }
    summary.textContent = this.depositPreviewText(
      'deposit_preview_summary',
      `You send ${amount}. Fee ${fee} is deducted. ${net} is credited to your wallet.`,
      { amount, fee, net }
    );
  },

  updateMmkDepositFeePreview() {
    const amount = parseFloat($('amountMmk')?.value);
    const preview = this.calculateMmkDepositFeePreviewClient(amount);
    if (window.EisyComponents?.depositFeePreview?.renderMmkDepositFeePreview) {
      window.EisyComponents.depositFeePreview.renderMmkDepositFeePreview(preview);
      return;
    }
    if ($('mmkDepositPreviewGross')) {
      $('mmkDepositPreviewGross').textContent = preview ? `${preview.amount_mmk.toLocaleString()} MMK` : '—';
    }
    if ($('mmkDepositPreviewFee')) {
      $('mmkDepositPreviewFee').textContent = preview ? preview.fee_label : '—';
    }
    if ($('mmkDepositPreviewNet')) {
      $('mmkDepositPreviewNet').textContent = preview
        ? (preview.invalid_net ? 'Invalid' : `${preview.net_mmk.toLocaleString()} MMK`)
        : '—';
    }
  },

  bindUsdtDepositForms() {
    $('usdtNetwork')?.addEventListener('change', () => {
      // TRON HD deposits are TRC20 only.
      this.updateUsdtDepositFeePreview();
    });

    $('usdtAmount')?.addEventListener('input', () => this.updateUsdtDepositFeePreview());
    document.addEventListener('eisy:langchange', () => this.updateUsdtDepositFeePreview());

    this.loadDepositFees().catch(() => {});
    this.updateUsdtDepositFeePreview();

    $('btnCreateTronDeposit')?.addEventListener('click', async () => {
      await this.loadTronHdDepositAddress().catch(() => {});
    });

    $('usdtDepositForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      $('btnCreateTronDeposit')?.click();
    });

    $('usdtDepositSubmitForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (this._usdtDepositSubmitInFlight) return;

      const hash = $('usdtTxnHash')?.value?.trim();
      if (!hash) {
        this.toast('Please enter your TxHash / Transaction ID', 'error');
        $('usdtTxnHash')?.focus();
        return;
      }
      if (!$('usdtActiveDepositId')?.value) {
        this.toast('Generate a deposit request first', 'error');
        return;
      }

      const btn = $('btnSubmitUsdtProof');
      this._usdtDepositSubmitInFlight = true;
      this.setSubmitBusy(btn, true, { loadingLabel: 'Submitting…' });

      try {
        const body = {
          deposit_id: parseInt($('usdtActiveDepositId').value, 10),
          tx_hash: hash,
          txn_id: hash,
        };
        if ($('usdtDepositNote')?.value?.trim()) {
          body.user_note = $('usdtDepositNote').value.trim();
        }

        let data;
        if (window.EisysServices?.deposit?.submitProof) {
            data = await window.EisysServices.deposit.submitProof(body);
        } else {
            data = await Auth.api('POST', '/api/deposit/submit', body, { sensitive: true });
        }

        if (data.pending_p2p || (data.pending && data.deposit?.is_p2p)) {
          this.resetUsdtDepositForm();
          this.toast(data.message || 'P2P deposit submitted — pending merchant/admin verification.', 'ok');
          this.log('P2P USDT deposit pending verification', 'ok');
          this.loadDepositHistory();
          this.loadTransactions();
          if (typeof AppNav !== 'undefined') AppNav.navigate('deposits', { pushHash: true });
          return;
        }

        if (data.auto_verified) {
          this.resetUsdtDepositForm();
          this.toast(data.message || 'USDT Deposit Approved Successfully!', 'ok');
          this.log('USDT deposit auto-verified on blockchain', 'ok');
          this.loadWallet();
          this.loadDepositHistory();
          this.loadTransactions();
          if (typeof AppNav !== 'undefined') AppNav.navigate('deposits', { pushHash: true });
          return;
        }

        if (data.pending) {
          this.toast(data.message || 'Transaction pending on blockchain or invalid TxHash.', 'error');
          this.log(data.message || 'USDT deposit pending on-chain', 'warn');
          this.loadDepositHistory();
          return;
        }

        this.resetUsdtDepositForm();
        await this.onPaymentProofSubmitted(
          data.message || 'USDT Deposit Submitted Successfully!'
        );
      } catch (err) {
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
        this.toast(err.message || 'Failed to submit USDT proof', 'error');
      } finally {
        // resetUsdtDepositForm clears the busy state; only restore if form still visible
        if (this._usdtDepositSubmitInFlight) {
          this._usdtDepositSubmitInFlight = false;
          if (!$('usdtDepositSubmitForm')?.classList.contains('hidden')) {
            this.setSubmitBusy(btn, false, { idleLabel: 'Submit USDT Deposit' });
          }
        }
      }
    });

    $('btnCopyUsdtAddress')?.addEventListener('click', async () => {
      const addr = this._usdtDepositAddress || $('usdtDepositAddress')?.textContent?.trim();
      if (!addr || addr === '—') return;
      await this.copyToClipboard(addr);
      this.copyToast('Address copied to clipboard!');
    });

    $('btnCopyUsdtOrderId')?.addEventListener('click', async () => {
      const orderId = $('usdtOrderIdDisplay')?.textContent?.trim();
      if (!orderId || orderId === '—') return;
      await this.copyToClipboard(orderId);
      this.copyToast('Order ID copied to clipboard!');
    });
  },

  resetWalletDepositForm() {
    $('depositForm')?.reset();
    $('depositSubmitForm')?.reset();
    $('refCodeBox')?.classList.add('hidden');
    $('depositSubmitForm')?.classList.add('hidden');
    const receipt = $('depositReceiptSummary');
    if (receipt) {
      receipt.classList.add('hidden');
      receipt.innerHTML = '';
    }
    const status = $('depositStatus');
    if (status) {
      status.textContent = 'Send payment, then submit transaction ID below.';
      status.className = 'status-line';
    }
    if ($('activeDepositId')) $('activeDepositId').value = '';
    this.clearDepositScreenshotPreview();
    this.hideDebugOutput('depositOutput');
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (typeof this._pollStop === 'function') {
      this._pollStop();
      this._pollStop = null;
    }
  },

  resetReloadModalForm() {
    $('reloadCardForm')?.reset();
    if ($('reloadPaymentMethod')) $('reloadPaymentMethod').value = 'wallet_usdt';
    this.hideDebugOutput('reloadOutput');
    this.updateReloadPreview();
  },

  async onPaymentProofSubmitted(message = 'Payment Proof Submitted Successfully!') {
    this.toast(message, 'ok');
    this.log('Payment proof submitted — pending admin approval', 'ok');
    await this.loadDepositHistory();
    this.loadTransactions();
    if (typeof AppNav !== 'undefined') {
      AppNav.navigate('deposits', { pushHash: true });
    }
    requestAnimationFrame(() => {
      $('depositHistoryTable')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  },

  async copyToClipboard(text) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  },

  formatCardNumber(raw) {
    const digits = String(raw || '').replace(/\s/g, '');
    return digits.replace(/(.{4})/g, '$1 ').trim();
  },

  formatAllCardDetails(card) {
    const number = this.formatCardNumber(card.card_number);
    return [
      `Card Number: ${number}`,
      `Expiry: ${card.exp_date}`,
      `CVV: ${card.cvv}`,
    ].join('\n');
  },

  normalizeWalletExpiry(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    const monthYear = text.match(/^(\d{1,2})\s*[/\-.]\s*(\d{2,4})$/);
    if (monthYear) {
      const month = Number(monthYear[1]);
      if (month >= 1 && month <= 12) {
        return `${String(month).padStart(2, '0')}/${monthYear[2].slice(-2)}`;
      }
    }
    const yearMonth = text.match(/^(\d{4})\s*[/\-.]\s*(\d{1,2})$/);
    if (yearMonth) {
      const month = Number(yearMonth[2]);
      if (month >= 1 && month <= 12) {
        return `${String(month).padStart(2, '0')}/${yearMonth[1].slice(-2)}`;
      }
    }
    const digits = text.replace(/\D/g, '');
    if (digits.length === 4 && digits === text.replace(/\s/g, '')) {
      const month = Number(digits.slice(0, 2));
      if (month >= 1 && month <= 12) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
    }
    if (digits.length === 6 && digits === text) {
      const monthFirst = Number(digits.slice(0, 2));
      if (monthFirst >= 1 && monthFirst <= 12) return `${digits.slice(0, 2)}/${digits.slice(4)}`;
      const monthLast = Number(digits.slice(4));
      if (monthLast >= 1 && monthLast <= 12) return `${digits.slice(4)}/${digits.slice(2, 4)}`;
    }
    return text;
  },

  walletClipboardParts(card) {
    const number = this.hasFullPagoPanDigits(card)
      ? String(card?.card_number || '').replace(/\D/g, '')
      : '';
    const expiry = this.normalizeWalletExpiry(card?.exp_date)
      || this.normalizeWalletExpiryFromParts(card?.expiry_month, card?.expiry_year);
    const cvv = String(card?.cvv || '').replace(/\D/g, '');
    return {
      number: number.length >= 12 ? number : '',
      expiry: expiry && expiry !== '—' ? expiry : '',
      cvv: cvv.length >= 3 ? cvv : '',
    };
  },

  normalizeWalletExpiryFromParts(month, year) {
    const m = String(month || '').replace(/\D/g, '').padStart(2, '0').slice(-2);
    let y = String(year || '').replace(/\D/g, '');
    if (y.length === 4) y = y.slice(-2);
    if (!m || Number(m) < 1 || Number(m) > 12 || y.length !== 2) return '';
    return `${m}/${y}`;
  },

  formatWalletClipboard(card) {
    const parts = this.walletClipboardParts(card);
    return [parts.number, parts.expiry, parts.cvv].join('\n');
  },

  bindCardCopyButtons() {
    $('cardDetailCopyNumber')?.addEventListener('click', async () => {
      const card = this.getCardDetailModalCard();
      if (!card?.card_number || !this.cardDetailRevealed) return;
      const raw = String(card.card_number).replace(/\s/g, '');
      await this.copyToClipboard(raw);
      this.copyToast('Copied to clipboard!');
      this.log('Card number copied', 'ok');
    });

    $('cardDetailCopyAll')?.addEventListener('click', async () => {
      const card = this.getCardDetailModalCard();
      if (!card?.card_number || !this.cardDetailRevealed) return;
      await this.copyToClipboard(this.formatAllCardDetails(card));
      this.copyToast('Copied to clipboard!');
      this.log('All card details copied', 'ok');
    });
  },

  bindCardSelector() {
    const cardSelect = $('cardSelect');
    if (cardSelect) {
      cardSelect.onchange = () => {
        const idx = parseInt(cardSelect.value, 10);
        if (!Number.isNaN(idx)) this.selectCard(idx);
      };
    }
    const prev = $('btnPrevCard');
    if (prev) {
      prev.onclick = () => {
        if (!this.allCards.length) return;
        const next = (this.activeCardIndex - 1 + this.allCards.length) % this.allCards.length;
        this.selectCard(next);
      };
    }
    const nextBtn = $('btnNextCard');
    if (nextBtn) {
      nextBtn.onclick = () => {
        if (!this.allCards.length) return;
        const next = (this.activeCardIndex + 1) % this.allCards.length;
        this.selectCard(next);
      };
    }
  },

  cardThumbLabel(card) {
    if (this.isCardPending(card)) return typeof t === 'function' ? t('pending') : 'Pending';
    return `•••• ${card.last4 || '????'}`;
  },

  cardStatusLabel(card) {
    if (!card) return '—';
    const map = {
      pending: typeof t === 'function' ? t('pending_issuance') : 'PENDING_ISSUANCE',
      active: typeof t === 'function' ? t('active') : 'ACTIVE',
      suspended: typeof t === 'function' ? t('suspended') : 'SUSPENDED',
      frozen: typeof t === 'function' ? t('frozen') : 'FROZEN',
      terminated: typeof t === 'function' ? t('terminated') : 'TERMINATED',
    };
    return map[this.resolveCardStatus(card)] || String(card.status || '—').toUpperCase();
  },

  openCardDetailsForActiveCard() {
    const card = this.allCards[this.activeCardIndex];
    if (!card || !this.isCardActive(card) || !card.card_number) return;
    this.openCardDetailModal(this.activeCardIndex);
  },

  renderCardSelector() {
    const section = $('cardSelectorSection');
    const thumbs = $('cardThumbnails');
    const select = $('cardSelect');

    if (!section || !thumbs || !select) return;

    if (!this.allCards.length) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    $('cardIndexLabel').textContent = `${this.activeCardIndex + 1} / ${this.allCards.length}`;

    select.innerHTML = this.allCards.map((c, i) =>
      `<option value="${i}" ${i === this.activeCardIndex ? 'selected' : ''}>${c.label}</option>`
    ).join('');

    thumbs.innerHTML = this.allCards.map((c, i) => {
      const pending = this.isCardPending(c);
      const active = this.isCardActive(c);
      const pillCls = this.cardStatusPillClass(c);
      return `
      <button type="button" class="card-thumb ${pending ? 'pending' : ''} ${active ? 'is-live' : ''} ${pillCls ? `status-${pillCls}` : ''} ${i === this.activeCardIndex ? 'active' : ''}"
        data-index="${i}" role="tab" aria-selected="${i === this.activeCardIndex}">
        <span class="card-thumb-brand">EISY MYANMAR</span>
        <span class="card-thumb-number">${this.cardThumbLabel(c)}</span>
        <span class="card-thumb-meta">
          <span class="card-status-pill ${pillCls}">${this.cardStatusLabel(c)}</span>
        </span>
      </button>`;
    }).join('');

    thumbs.querySelectorAll('.card-thumb').forEach((btn) => {
      btn.onclick = () => {
        const idx = parseInt(btn.dataset.index, 10);
        if (Number.isNaN(idx)) return;
        this.selectCard(idx);
        this.openCardDetailModal(idx);
      };
    });

    $('btnPrevCard').disabled = this.allCards.length <= 1;
    $('btnNextCard').disabled = this.allCards.length <= 1;
  },

  cardDetailModalIndex: null,
  cardDetailRevealed: false,

  openCardDetailModal(index = this.activeCardIndex) {
    if (!this.allCards.length) return;
    const idx = Number.isFinite(index) ? index : this.activeCardIndex;
    if (idx < 0 || idx >= this.allCards.length) return;
    this.cardDetailModalIndex = idx;
    this.cardDetailRevealed = false;
    this.selectCard(idx);
    this.renderCardDetailModal();
    $('cardDetailModal')?.classList.remove('hidden');
    document.body.classList.add('modal-open');
  },

  closeCardDetailModal() {
    $('cardDetailModal')?.classList.add('hidden');
    this.cardDetailModalIndex = null;
    this.cardDetailRevealed = false;
    const err = $('cardDetailError');
    if (err) {
      err.textContent = '';
      err.classList.add('hidden');
    }
    if (!$('reloadCardModal') || $('reloadCardModal').classList.contains('hidden')) {
      if (!$('withdrawUsdtModal') || $('withdrawUsdtModal').classList.contains('hidden')) {
        document.body.classList.remove('modal-open');
      }
    }
  },

  getCardDetailModalCard() {
    const idx = this.cardDetailModalIndex;
    if (idx == null || !this.allCards[idx]) return null;
    return this.allCards[idx];
  },

  formatCardCreatedAt(value) {
    if (!value) return '—';
    try {
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      return d.toLocaleString();
    } catch (_) {
      return String(value);
    }
  },

  renderCardDetailModal() {
    const card = this.getCardDetailModalCard();
    const err = $('cardDetailError');
    if (err) {
      err.textContent = '';
      err.classList.add('hidden');
    }
    if (!card) {
      this.closeCardDetailModal();
      return;
    }

    const pending = this.isCardPending(card);
    const active = this.isCardActive(card);
    const pillCls = this.cardStatusPillClass(card);
    const statusLabel = this.cardStatusLabel(card);
    const canReveal = active && Boolean(card.card_number);
    const showDetails = canReveal && this.cardDetailRevealed;

    if ($('cardDetailModalTitle')) {
      $('cardDetailModalTitle').textContent = card.label || (typeof t === 'function' ? t('card_detail_modal_title') : 'Card Details');
    }

    const statusPill = $('cardDetailStatusPill');
    if (statusPill) {
      statusPill.textContent = statusLabel;
      statusPill.className = `card-status-pill ${pillCls}`;
    }
    if ($('cardDetailStatus')) $('cardDetailStatus').textContent = statusLabel;
    if ($('cardDetailLabel')) $('cardDetailLabel').textContent = card.label || `•••• ${card.last4 || '????'}`;
    if ($('cardDetailHolder')) $('cardDetailHolder').textContent = card.card_holder_name || '—';
    if ($('cardDetailCreated')) $('cardDetailCreated').textContent = this.formatCardCreatedAt(card.created_at || card.activated_at);

    const balanceEl = $('cardDetailBalance');
    if (balanceEl) {
      if (pending) balanceEl.textContent = typeof t === 'function' ? t('balance_pending') : 'Balance pending';
      else if (card.balance_usd != null && Number.isFinite(Number(card.balance_usd))) {
        balanceEl.textContent = `$${Number(card.balance_usd).toFixed(2)} USD`;
      } else {
        balanceEl.textContent = '$0.00 USD';
      }
    }

    if (showDetails) {
      if ($('cardDetailNumber')) $('cardDetailNumber').textContent = this.formatCardNumber(card.card_number);
      if ($('cardDetailExp')) $('cardDetailExp').textContent = card.exp_date || '—';
      if ($('cardDetailCvv')) $('cardDetailCvv').textContent = card.cvv || '—';
    } else if (pending) {
      if ($('cardDetailNumber')) $('cardDetailNumber').textContent = '•••• •••• •••• ••••';
      if ($('cardDetailExp')) $('cardDetailExp').textContent = '—';
      if ($('cardDetailCvv')) $('cardDetailCvv').textContent = '—';
    } else {
      if ($('cardDetailNumber')) $('cardDetailNumber').textContent = `•••• •••• •••• ${card.last4 || '????'}`;
      if ($('cardDetailExp')) $('cardDetailExp').textContent = '**/**';
      if ($('cardDetailCvv')) $('cardDetailCvv').textContent = '***';
    }

    const reasonEl = $('cardDetailStatusReason');
    if (reasonEl) {
      const alertMsg = this.cardStatusAlertMessage(card);
      const reason = [alertMsg, card.status_reason].filter(Boolean).join(' — ');
      if (reason) {
        reasonEl.textContent = reason;
        reasonEl.classList.remove('hidden');
      } else {
        reasonEl.textContent = '';
        reasonEl.classList.add('hidden');
      }
    }

    const revealBtn = $('cardDetailRevealBtn');
    if (revealBtn) {
      revealBtn.disabled = !canReveal;
      revealBtn.textContent = showDetails
        ? (typeof t === 'function' ? t('hide_card_details') : 'Hide Card Details')
        : (typeof t === 'function' ? t('show_card_details') : 'Show Card Details');
    }

    const reloadBtn = $('cardDetailReloadBtn');
    if (reloadBtn) reloadBtn.disabled = !active;

    const deleteBtn = $('cardDetailDeleteBtn');
    if (deleteBtn) deleteBtn.disabled = false;

    const copyActions = $('cardDetailCopyActions');
    if (copyActions) {
      copyActions.classList.toggle('hidden', !showDetails);
    }
  },

  async removeCardFromDetailModal() {
    const card = this.getCardDetailModalCard();
    if (!card?.id) return;

    const confirmMsg = typeof t === 'function'
      ? t('card_delete_confirm')
      : 'Remove this card from My Cards? Pending requests will be cancelled.';
    if (!window.confirm(confirmMsg)) return;

    const deleteBtn = $('cardDetailDeleteBtn');
    const err = $('cardDetailError');
    if (deleteBtn) deleteBtn.disabled = true;
    if (err) {
      err.textContent = '';
      err.classList.add('hidden');
    }

    try {
      const data = window.EisyServices?.cards?.remove
        ? await window.EisyServices.cards.remove(card.id)
        : await Auth.api('POST', `/api/user/cards/${card.id}/remove`, { reason: 'Removed by user' }, { sensitive: true });

      this.toast(data.message || 'Card removed', 'ok');
      this.log(`Card ${card.id} removed from My Cards`, 'ok');
      this.closeCardDetailModal();
      this.clearCardsCache();
      if (Array.isArray(data.cards)) {
        this.allCards = this.filterVisibleCards(data.cards);
        this.activeCardIndex = typeof data.active_index === 'number' ? data.active_index : 0;
        if (this.activeCardIndex >= this.allCards.length) this.activeCardIndex = 0;
        this.saveCardsCache(this.allCards);
        if (!this.allCards.length) {
          this.currentCard = null;
          $('cardSelectorSection')?.classList.add('hidden');
          $('cardPendingNotice')?.classList.add('hidden');
          if ($('cardBalanceDisplay')) $('cardBalanceDisplay').textContent = '—';
          if ($('sumCard')) $('sumCard').textContent = 'No card';
          this.updateCardStatusSummary(null);
        } else {
          this.renderCardSelector();
          this.renderActiveCard(this.allCards[this.activeCardIndex]);
          this.populateReloadCardSelect();
        }
      } else {
        await this.loadAllCards({ forceRefresh: true, preserveSelection: false, silent: true });
      }
    } catch (e) {
      const message = e.message || 'Failed to remove card';
      if (err) {
        err.textContent = message;
        err.classList.remove('hidden');
      }
      this.toast(message, 'error');
    } finally {
      if (deleteBtn) deleteBtn.disabled = false;
    }
  },

  bindCardDetailModal() {
    if (this._cardDetailModalBound) return;
    this._cardDetailModalBound = true;

    $('cardDetailModalClose')?.addEventListener('click', () => this.closeCardDetailModal());
    $('cardDetailModal')?.addEventListener('click', (e) => {
      if (e.target === $('cardDetailModal')) this.closeCardDetailModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const modal = $('cardDetailModal');
      if (modal && !modal.classList.contains('hidden')) this.closeCardDetailModal();
    });

    $('cardDetailRevealBtn')?.addEventListener('click', () => {
      const card = this.getCardDetailModalCard();
      if (!card || !this.isCardActive(card) || !card.card_number) return;
      this.cardDetailRevealed = !this.cardDetailRevealed;
      this.renderCardDetailModal();
    });

    $('cardDetailReloadBtn')?.addEventListener('click', () => {
      const card = this.getCardDetailModalCard();
      if (!card || !this.isCardActive(card)) return;
      this.closeCardDetailModal();
      this.openReloadModal(card.id);
    });

    $('cardDetailDeleteBtn')?.addEventListener('click', () => this.removeCardFromDetailModal());
  },

  selectCard(index) {
    if (!this.allCards.length || index < 0 || index >= this.allCards.length) return;
    this.activeCardIndex = index;
    this.renderCardSelector();
    this.renderActiveCard(this.allCards[index]);
  },

  updateCardStatusSummary(card) {
    const statusEl = $('sumCardStatus');
    if (!statusEl) return;
    if (!card) {
      statusEl.textContent = '—';
      statusEl.className = 'value';
      return;
    }
    const label = this.cardStatusLabel(card);
    const pillCls = this.cardStatusPillClass(card);
    statusEl.textContent = label;
    statusEl.className = `value card-status-pill ${pillCls}`;
  },

  renderActiveCard(card) {
    const pending = this.isCardPending(card);
    const active = this.isCardActive(card);
    this.currentCard = pending ? null : card;

    const pillCls = this.cardStatusPillClass(card);
    const canRevealDetails = active && Boolean(card?.card_number);

    const detailsTitle = $('cardDetailsTitle');
    if (detailsTitle) detailsTitle.textContent = card ? `— ${card.label}` : '';

    const statusDisplay = $('cardStatusDisplay');
    if (statusDisplay) {
      statusDisplay.textContent = card ? this.cardStatusLabel(card) : '—';
      statusDisplay.className = `card-status-pill ${pillCls}`;
    }
    const last4Display = $('cardLast4Display');
    if (last4Display) {
      last4Display.textContent = card
        ? (pending ? 'Awaiting issuance' : `•••• ${card.last4 || '????'}`)
        : '—';
    }

    const balanceDisplay = $('cardBalanceDisplay');
    if (balanceDisplay) {
      if (!card || pending) {
        balanceDisplay.textContent = pending ? 'Balance pending' : '—';
      } else if (card.balance_usd != null && Number.isFinite(Number(card.balance_usd))) {
        balanceDisplay.textContent = `$${Number(card.balance_usd).toFixed(2)} USD`;
      } else {
        balanceDisplay.textContent = '$0.00 USD';
      }
    }

    const showBtn = $('btnShowCardDetails');
    if (showBtn) {
      showBtn.disabled = !canRevealDetails;
      showBtn.textContent = typeof t === 'function' ? t('show_card_details') : 'Show Card Details';
    }

    const reloadBtn = $('btnReloadSelectedCard');
    if (reloadBtn) reloadBtn.disabled = !active;

    const alertEl = $('cardStatusAlert');
    const alertMsg = card ? this.cardStatusAlertMessage(card) : '';
    if (alertEl) {
      if (alertMsg) {
        alertEl.textContent = alertMsg;
        alertEl.className = `card-status-alert ${pillCls}`;
        alertEl.classList.remove('hidden');
        if (card.status_reason) {
          alertEl.textContent = `${alertMsg} (${card.status_reason})`;
        }
      } else {
        alertEl.textContent = '';
        alertEl.classList.add('hidden');
      }
    }

    if (!card) {
      $('cardPendingNotice').classList.add('hidden');
      $('sumCard').textContent = '—';
      this.updateCardStatusSummary(null);
      return;
    }

    $('sumCard').textContent = pending ? 'Pending approval' : `•••• ${card.last4 || '????'}`;
    this.updateCardStatusSummary(card);

    if (pending) {
      $('cardPendingNotice').classList.remove('hidden');
    } else {
      $('cardPendingNotice').classList.add('hidden');
    }
  },

  setInlineError(id, message) {
    const el = $(id);
    if (!el) return;
    if (message) {
      el.textContent = message;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  },

  otpStatusEl(btn) {
    const id = btn?.dataset?.otpStatus;
    return id ? document.getElementById(id) : null;
  },

  clearOtpResendTimer(btn) {
    const timer = this._otpResendTimers?.get(btn);
    if (timer) clearInterval(timer);
    this._otpResendTimers?.delete(btn);
  },

  beginOtpSend(btn) {
    if (!btn) return;
    if (!btn.dataset.otpIdle) btn.dataset.otpIdle = (btn.textContent || '').trim();
    this.clearOtpResendTimer(btn);
    btn.disabled = true;
    btn.classList.add('is-busy');
    btn.classList.remove('is-cooldown');
    btn.setAttribute('aria-busy', 'true');
    btn.innerHTML = '<span class="btn-spinner" aria-hidden="true"></span><span>Sending…</span>';
  },

  startOtpResendCountdown(btn, seconds) {
    if (!btn) return;
    const total = Math.max(1, Math.round(Number(seconds) || 60));
    const status = this.otpStatusEl(btn);
    this.clearOtpResendTimer(btn);
    btn.classList.remove('is-busy');
    btn.classList.add('is-cooldown');
    btn.removeAttribute('aria-busy');
    btn.disabled = true;
    btn.dataset.otpIdle = 'Resend OTP';
    let left = total;
    const paint = () => {
      if (left <= 0) {
        this.clearOtpResendTimer(btn);
        btn.disabled = false;
        btn.classList.remove('is-cooldown');
        btn.textContent = 'Resend OTP';
        if (status) status.textContent = 'You can request a new code.';
        return;
      }
      btn.textContent = `Resend OTP in ${left}s`;
      if (status && left === total) status.textContent = `Code sent. Resend OTP in ${left}s.`;
      left -= 1;
    };
    paint();
    if (!this._otpResendTimers) this._otpResendTimers = new Map();
    this._otpResendTimers.set(btn, setInterval(paint, 1000));
  },

  finishOtpSend(btn, { ok, seconds, err } = {}) {
    if (!btn) return;
    const retry = Number(err?.response?.retry_after_seconds);
    if (!ok && err?.code === 'OTP_RESEND_COOLDOWN' && retry > 0) {
      this.startOtpResendCountdown(btn, retry);
      return;
    }
    btn.classList.remove('is-busy');
    btn.removeAttribute('aria-busy');
    if (!ok) {
      btn.disabled = false;
      btn.classList.remove('is-cooldown');
      btn.textContent = btn.dataset.otpIdle || 'Resend OTP';
      return;
    }
    this.startOtpResendCountdown(btn, seconds || 60);
  },

  bindAuthForms() {
    const authTabs = $('authTabs');
    if (!authTabs) {
      console.warn('[Dashboard] #authTabs missing — auth UI not bound');
      return;
    }

    authTabs.querySelectorAll('.tab').forEach((tab) => {
      tab.onclick = () => {
        authTabs.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
        tab.classList.add('active');
        $('panelLogin').classList.toggle('hidden', tab.dataset.tab !== 'login');
        $('panelRegister').classList.toggle('hidden', tab.dataset.tab !== 'register');
        this.hideDevOtp();
      };
    });

    const startGoogleAuth = async (btn) => {
      if (btn) btn.disabled = true;
      try {
        await Auth.loginWithGoogle();
        // Redirect to Google happens inside signInWithOAuth; keep button disabled.
      } catch (err) {
        if (btn) btn.disabled = false;
        const msg = err?.message || 'Google Sign-In failed';
        this.toast(msg, 'error');
        this.log(msg, 'error');
      }
    };

    document.querySelectorAll('[data-google-auth]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        startGoogleAuth(btn);
      });
    });

    $('backToDashboardBtn')?.addEventListener('click', () => this.presentHubHome());
    $('accountSignInBtn')?.addEventListener('click', () => this.showHubSignIn());

    const loginPinForm = $('loginPinForm');
    if (loginPinForm) {
      loginPinForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = $('loginEmail')?.value.trim();
        const pin = $('loginPin')?.value.trim();
        if (!email || !pin) {
          this.toast('Email and PIN are required', 'error');
          return;
        }
        const btn = $('loginPinBtn');
        if (btn) btn.disabled = true;
        try {
          await Auth.loginWithPin(email, pin);
          this.log('Logged in with PIN', 'ok');
          $('pinUnlockModal')?.classList.add('hidden');
          this.refreshAuthUI();
        } catch (err) {
          const msg = err.message || 'PIN login failed';
          // Surface missing-user / undefined ReferenceErrors clearly (never show raw "User is not defined").
          const friendly = /User is not defined/i.test(msg)
            ? 'Sign-in is temporarily unavailable. Please try again or use email OTP.'
            : msg;
          this.toast(friendly, 'error');
          this.log(friendly, 'error');
          this.setInlineError?.('loginPinError', friendly);
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    const loginSendOtpForm = $('loginSendOtpForm');
    if (loginSendOtpForm) {
      loginSendOtpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        this.setInlineError('regAuthError', null);
        const email = $('loginEmail').value.trim();
        if (!email) {
          this.toast('Please enter your email address', 'error');
          return;
        }
        const btn = $('loginSendOtp');
        this.beginOtpSend(btn);
        try {
          const data = await Auth.sendLoginOtp(email);
          $('loginVerifyForm')?.classList.remove('hidden');
          this.showDevOtp(data, 'loginOtp');
          this.toast('Login OTP sent!', 'ok', data.dev_otp || null);
          this.log(`OTP sent to ${email}`, 'ok');
          $('loginOtp')?.focus();
          this.finishOtpSend(btn, { ok: true, seconds: data.resend_after_seconds });
        } catch (err) {
          this.finishOtpSend(btn, { ok: false, err });
          this.toast(err.message || 'Failed to send OTP', 'error');
          this.log(err.message, 'error');
        }
      });
    }

    const loginVerifyForm = $('loginVerifyForm');
    if (loginVerifyForm) {
      loginVerifyForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await Auth.verifyLoginOtp($('loginEmail').value.trim(), $('loginOtp').value.trim());
          this.log('Logged in successfully', 'ok');
          if (Auth.needsPinUnlock()) {
            this.openPinUnlockModal();
          }
          this.refreshAuthUI();
        } catch (err) {
          this.log(err.message, 'error');
        }
      });
    }

    const bioLoginBtn = $('bioLoginBtn');
    if (bioLoginBtn) {
      bioLoginBtn.onclick = async () => {
        try {
          await Auth.biometricLogin($('loginEmail')?.value.trim());
          this.log('Biometric login successful', 'ok');
          $('pinUnlockModal')?.classList.add('hidden');
          this.refreshAuthUI();
        } catch (err) {
          this.log(err.message, 'error');
          this.toast(err.message || 'Biometric login failed', 'error');
        }
      };
    }

    const registerSendOtpForm = $('registerSendOtpForm');
    if (registerSendOtpForm) {
      registerSendOtpForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        this.setInlineError('regAuthError', null);
        const email = $('regEmail').value.trim();
        const pin = $('regPin').value.trim();

        if (!email) {
          this.toast('Please enter an email address to register', 'error');
          this.setInlineError('regAuthError', 'Email is required.');
          return;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          this.toast('Please enter a valid email address', 'error');
          this.setInlineError('regAuthError', 'Invalid email format.');
          return;
        }
        if (pin && !/^\d{6}$/.test(pin)) {
          this.toast('PIN must be exactly 6 digits', 'error');
          this.setInlineError('regAuthError', 'PIN must be 6 digits (or leave blank and set later).');
          return;
        }

        const btn = $('registerSendOtp');
        this.beginOtpSend(btn);
        try {
          const data = await Auth.sendRegisterOtp(email);
          $('registerCompleteForm')?.classList.remove('hidden');
          this.showDevOtp(data, 'regOtp');
          const otp = data.dev_otp;
          if (otp) {
            this.toast('Registration OTP — use this code:', 'ok', otp);
          } else {
            this.toast('Registration OTP sent! Check your email.', 'ok');
          }
          this.log(`Registration OTP sent to ${email}`, 'ok');
          $('regOtp')?.focus();
          this.finishOtpSend(btn, { ok: true, seconds: data.resend_after_seconds });
        } catch (err) {
          this.finishOtpSend(btn, { ok: false, err });
          const msg = err.message || 'Failed to send registration OTP';
          this.toast(msg, 'error');
          this.setInlineError('regAuthError', msg);
          if (msg.includes('already registered')) {
            this.setInlineError('regAuthError', `${msg} — switch to Login tab instead.`);
          }
          this.log(msg, 'error');
        }
      });
    }

    const registerCompleteForm = $('registerCompleteForm');
    if (registerCompleteForm) {
      registerCompleteForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const pin = $('regPin')?.value.trim() || '';
          const data = await Auth.completeRegister({
            email: $('regEmail').value.trim(),
            otp: $('regOtp').value.trim(),
            name: $('regName').value.trim(),
            phone: $('regPhone').value.trim() || undefined,
            pin: pin || undefined,
          });
          this.log('Account created and logged in', 'ok');
          this.refreshAuthUI();
          if (data?.needs_pin_setup || !data?.user?.has_pin) {
            this.openPinSetupModal();
            this.toast('Account created — set your 6-digit security PIN to continue', 'ok');
          }
        } catch (err) {
          this.log(err.message, 'error');
          this.toast(err.message || 'Registration failed', 'error');
        }
      });
    }

    const pinSetupForm = $('pinSetupForm');
    if (pinSetupForm) {
      pinSetupForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const pin = $('setupPin')?.value.trim() || '';
        const confirmPin = $('setupPinConfirm')?.value.trim() || pin;
        const errEl = $('pinSetupError');
        const btn = $('pinSetupBtn');
        try {
          if (!/^\d{6}$/.test(pin)) throw new Error('PIN must be exactly 6 digits');
          if (pin !== confirmPin) throw new Error('PIN confirmation does not match');
          if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
          if (errEl) errEl.textContent = '';
          await Auth.setPin(pin);
          $('pinSetupModal')?.classList.add('hidden');
          if ($('setupPin')) $('setupPin').value = '';
          if ($('setupPinConfirm')) $('setupPinConfirm').value = '';
          this.toast('Security PIN saved', 'ok');
          this.log('PIN set successfully', 'ok');
          await this.ensureSessionUser({ force: true }).catch(() => null);
          this.refreshAuthUI();
        } catch (err) {
          if (errEl) errEl.textContent = err.message || 'Could not save PIN';
          this.toast(err.message || 'Could not save PIN', 'error');
        } finally {
          if (btn) { btn.disabled = false; btn.textContent = 'Save PIN'; }
        }
      });
    }

    const pinUnlockForm = $('pinUnlockForm');
    if (pinUnlockForm && pinUnlockForm.dataset.bound !== '1') {
      pinUnlockForm.dataset.bound = '1';
      pinUnlockForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('pinUnlockBtn');
        const prev = btn?.textContent;
        if (btn) {
          btn.disabled = true;
          btn.textContent = 'Verifying…';
        }
        try {
          await Auth.verifyPin($('unlockPin').value.trim());
          const wasPurchase = $('pinUnlockModal')?.dataset?.pinReason === 'purchase';
          this.closePinUnlockModal({ clearPending: false });
          this.log('PIN verified — sensitive access unlocked', 'ok');
          this.invalidateFetch('wallet', 'deposits', 'usdtWallet', 'cards');
          this.refreshAuthUI();
          if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
            this.loadUsdtWalletPage(true);
          }
          if (wasPurchase) {
            this.toast?.(
              (typeof t === 'function' ? t('pin_unlock_purchase_ok') : null) || 'Purchase authorized',
              'ok'
            );
          }
          await this.runPendingSensitiveAction();
        } catch (err) {
          if ($('pinUnlockError')) $('pinUnlockError').textContent = err.message;
        } finally {
          if (btn) {
            btn.disabled = false;
            btn.textContent = prev || 'Verify PIN';
          }
        }
      });
    }

    const pinUnlockClose = $('pinUnlockModalClose');
    if (pinUnlockClose && pinUnlockClose.dataset.bound !== '1') {
      pinUnlockClose.dataset.bound = '1';
      pinUnlockClose.addEventListener('click', () => this.closePinUnlockModal());
    }

    const pinUnlockBioBtn = $('pinUnlockBioBtn');
    if (pinUnlockBioBtn && pinUnlockBioBtn.dataset.bound !== '1') {
      pinUnlockBioBtn.dataset.bound = '1';
      pinUnlockBioBtn.addEventListener('click', async () => {
        const prev = pinUnlockBioBtn.textContent;
        pinUnlockBioBtn.disabled = true;
        pinUnlockBioBtn.textContent = 'Checking…';
        try {
          await Auth.biometricLogin(Auth.user?.email || Auth.getDeviceProfile?.()?.email || '');
          const wasPurchase = $('pinUnlockModal')?.dataset?.pinReason === 'purchase';
          this.closePinUnlockModal({ clearPending: false });
          this.log('Biometric unlock successful', 'ok');
          this.invalidateFetch('wallet', 'deposits', 'usdtWallet', 'cards');
          this.refreshAuthUI();
          if (wasPurchase) {
            this.toast?.(
              (typeof t === 'function' ? t('pin_unlock_purchase_ok') : null) || 'Purchase authorized',
              'ok'
            );
          }
          await this.runPendingSensitiveAction();
        } catch (err) {
          if ($('pinUnlockError')) $('pinUnlockError').textContent = err.message || 'Biometric unlock failed';
          this.toast?.(err.message || 'Biometric unlock failed', 'error');
        } finally {
          pinUnlockBioBtn.disabled = false;
          pinUnlockBioBtn.textContent = prev || 'Use biometrics';
        }
      });
    }

    const pinForgotBtn = $('pinForgotBtn');
    if (pinForgotBtn) {
      pinForgotBtn.onclick = () => {
        const section = $('pinResetEmailSection');
        section?.classList.remove('hidden');
        const emailInput = $('pinResetEmail');
        if (emailInput && !emailInput.value) {
          emailInput.value = Auth.user?.email || $('loginEmail')?.value || '';
        }
        emailInput?.focus();
        window.EisyScroll?.ensureVisible?.(emailInput);
        // Scroll the expanded reset block into the modal viewport above the keyboard.
        window.setTimeout(() => {
          try {
            section?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
          } catch (_) { /* ignore */ }
        }, 300);
      };
    }

    const pinResetSendOtpBtn = $('pinResetSendOtpBtn');
    if (pinResetSendOtpBtn) {
      pinResetSendOtpBtn.onclick = async () => {
        this.beginOtpSend(pinResetSendOtpBtn);
        try {
          const email = ($('pinResetEmail')?.value || Auth.user?.email || '').trim();
          const data = await Auth.sendPinResetOtp(email);
          const confirmForm = $('pinResetConfirmForm');
          confirmForm?.classList.remove('hidden');
          this.showDevOtp?.(data, 'pinResetOtp');
          this.toast(data.message || 'PIN reset code sent to your email', 'ok', data.dev_otp);
          const otpInput = $('pinResetOtp');
          otpInput?.focus();
          window.EisyScroll?.ensureVisible?.(otpInput);
          window.setTimeout(() => {
            try {
              confirmForm?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
              otpInput?.scrollIntoView({ block: 'center', behavior: 'auto' });
            } catch (_) { /* ignore */ }
          }, 300);
          this.finishOtpSend(pinResetSendOtpBtn, { ok: true, seconds: data.resend_after_seconds });
        } catch (err) {
          this.finishOtpSend(pinResetSendOtpBtn, { ok: false, err });
          $('pinResetError').textContent = err.message || 'Failed to send reset code';
          this.toast(err.message || 'Failed to send reset code', 'error');
        }
      };
    }

    const pinResetConfirmForm = $('pinResetConfirmForm');
    if (pinResetConfirmForm) {
      pinResetConfirmForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('pinResetError');
        try {
          if (errEl) errEl.textContent = '';
          await Auth.completePinReset({
            email: ($('pinResetEmail')?.value || Auth.user?.email || '').trim(),
            otp: $('pinResetOtp')?.value.trim(),
            pin: $('pinResetNew')?.value.trim(),
            confirmPin: $('pinResetConfirm')?.value.trim(),
          });
          $('pinUnlockModal')?.classList.add('hidden');
          $('pinResetEmailSection')?.classList.add('hidden');
          pinResetConfirmForm.classList.add('hidden');
          this.toast('PIN reset via email — unlocked', 'ok');
          this.invalidateFetch('wallet', 'deposits', 'usdtWallet', 'cards');
          this.refreshAuthUI();
        } catch (err) {
          if (errEl) errEl.textContent = err.message || 'PIN reset failed';
          this.toast(err.message || 'PIN reset failed', 'error');
        }
      });
    }

    const showPinResetBtn = $('showPinResetBtn');
    if (showPinResetBtn) {
      showPinResetBtn.onclick = () => {
        const section = $('authPinResetSection');
        section?.classList.toggle('hidden');
        const email = $('authPinResetEmail');
        if (email && !email.value) email.value = $('loginEmail')?.value || '';
        email?.focus();
      };
    }

    const authPinResetSendForm = $('authPinResetSendForm');
    if (authPinResetSendForm) {
      authPinResetSendForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('authPinResetError');
        const btn = $('authPinResetSendBtn');
        this.beginOtpSend(btn);
        try {
          if (errEl) errEl.textContent = '';
          const email = $('authPinResetEmail')?.value.trim();
          const data = await Auth.sendPinResetOtp(email);
          $('authPinResetConfirmForm')?.classList.remove('hidden');
          this.showDevOtp?.(data, 'authPinResetOtp');
          this.toast(data.message || 'PIN reset code sent', 'ok', data.dev_otp);
          this.finishOtpSend(btn, { ok: true, seconds: data.resend_after_seconds });
        } catch (err) {
          this.finishOtpSend(btn, { ok: false, err });
          if (errEl) errEl.textContent = err.message || 'Failed to send reset code';
          this.toast(err.message || 'Failed to send reset code', 'error');
        }
      });
    }

    const authPinResetConfirmForm = $('authPinResetConfirmForm');
    if (authPinResetConfirmForm) {
      authPinResetConfirmForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('authPinResetError');
        try {
          if (errEl) errEl.textContent = '';
          await Auth.completePinReset({
            email: $('authPinResetEmail')?.value.trim(),
            otp: $('authPinResetOtp')?.value.trim(),
            pin: $('authPinResetNew')?.value.trim(),
            confirmPin: $('authPinResetConfirm')?.value.trim(),
          });
          authPinResetConfirmForm.classList.add('hidden');
          $('authPinResetSection')?.classList.add('hidden');
          this.toast('PIN reset via email — signed in', 'ok');
          this.invalidateFetch('wallet', 'deposits', 'usdtWallet', 'cards');
          this.refreshAuthUI();
        } catch (err) {
          if (errEl) errEl.textContent = err.message || 'PIN reset failed';
          this.toast(err.message || 'PIN reset failed', 'error');
        }
      });
    }

    const settingsPinResetBtn = $('settingsPinResetBtn');
    if (settingsPinResetBtn) {
      settingsPinResetBtn.onclick = async () => {
        this.beginOtpSend(settingsPinResetBtn);
        try {
          const data = await Auth.sendPinResetOtp(Auth.user?.email);
          $('settingsPinResetForm')?.classList.remove('hidden');
          this.showDevOtp?.(data, 'settingsPinResetOtp');
          this.toast(data.message || 'PIN reset code sent', 'ok', data.dev_otp);
          this.finishOtpSend(settingsPinResetBtn, { ok: true, seconds: data.resend_after_seconds });
        } catch (err) {
          this.finishOtpSend(settingsPinResetBtn, { ok: false, err });
          this.toast(err.message || 'Failed to send reset code', 'error');
        }
      };
    }

    const settingsPinResetForm = $('settingsPinResetForm');
    if (settingsPinResetForm) {
      settingsPinResetForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('settingsPinResetError');
        try {
          errEl?.classList.add('hidden');
          await Auth.completePinReset({
            email: Auth.user?.email,
            otp: $('settingsPinResetOtp')?.value.trim(),
            pin: $('settingsPinResetNew')?.value.trim(),
            confirmPin: $('settingsPinResetConfirm')?.value.trim(),
          });
          settingsPinResetForm.classList.add('hidden');
          this.toast('PIN reset via email — unlocked', 'ok');
          this.invalidateFetch('wallet', 'deposits', 'usdtWallet', 'cards');
          this.refreshAuthUI();
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || 'PIN reset failed';
            errEl.classList.remove('hidden');
          }
          this.toast(err.message || 'PIN reset failed', 'error');
        }
      });
    }

    const registerBioBtn = $('registerBioBtn');
    if (registerBioBtn) {
      registerBioBtn.onclick = async () => {
        try {
          await Auth.registerBiometrics();
          if (Auth.user?.email) {
            Auth.saveDeviceProfile({ email: Auth.user.email, biometricsEnabled: true });
          }
          Auth.initLoginPanel();
          this.log('Biometrics registered for this device', 'ok');
        } catch (err) {
          this.log(err.message, 'error');
        }
      };
    }

    const logoutBtn = $('logoutBtn');
    if (logoutBtn) {
      logoutBtn.onclick = async () => {
        await Auth.logout();
        Auth.initLoginPanel();
        this.log('Logged out', 'ok');
        this._navInitialized = false;
        history.replaceState(null, '', window.location.pathname + window.location.search);
        this.refreshAuthUI();
      };
    }

    const unlockBtn = $('unlockBtn');
    if (unlockBtn) unlockBtn.onclick = () => this.openPinUnlockModal();
    $('unlockBtnSettings')?.addEventListener('click', () => this.openPinUnlockModal());
    $('registerBioBtnSettings')?.addEventListener('click', () => $('registerBioBtn')?.click());
    $('logoutBtnSettings')?.addEventListener('click', () => $('logoutBtn')?.click());

    this.bindAccountMenu();
  },

  bindAccountMenu() {
    const menu = $('accountMenu');
    const toggle = $('accountMenuToggle');
    const panel = $('accountMenuPanel');
    if (!menu || !toggle || !panel || menu.dataset.bound === '1') return;
    menu.dataset.bound = '1';

    const setOpen = (open) => {
      menu.classList.toggle('is-open', open);
      panel.classList.toggle('hidden', !open);
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    };

    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.isHubGateway() && !Auth.isLoggedIn()) {
        setOpen(false);
        this.showHubSignIn();
        return;
      }
      setOpen(!menu.classList.contains('is-open'));
    });

    panel.addEventListener('click', (e) => {
      const item = e.target.closest('.account-menu-item');
      if (!item) return;
      // Close after choosing an account/security action
      setOpen(false);
    });

    document.addEventListener('click', (e) => {
      if (!menu.classList.contains('is-open')) return;
      if (menu.contains(e.target)) return;
      setOpen(false);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && menu.classList.contains('is-open')) {
        setOpen(false);
        toggle.focus();
      }
    });
  },

  validatePasswordClient(newPassword, confirmPassword, currentPassword, hasPassword) {
    const next = String(newPassword || '');
    const confirm = String(confirmPassword || '');
    const current = String(currentPassword || '');
    if (hasPassword && !current) {
      return 'Current password is required';
    }
    if (next.length < 6) {
      return 'Password must be at least 6 characters';
    }
    if (next.length > 128) {
      return 'Password must be at most 128 characters';
    }
    if (next !== confirm) {
      return 'New password and confirmation do not match';
    }
    return null;
  },

  formatUserPhone(phone) {
    const value = String(phone || '').trim();
    if (!value) return null;
    if (/^e[0-9a-f]{12}$/i.test(value)) return null;
    return value;
  },

  updateProfileFormUI() {
    const user = Auth.user || {};
    this.applySessionUserToUI(user);
    const nameEl = $('profileName');
    const emailEl = $('profileEmail');
    const phoneEl = $('profilePhone');
    const errEl = $('profileFormError');
    if (nameEl) nameEl.value = user.name || '';
    if (emailEl) emailEl.value = user.email || '';
    if (phoneEl) {
      phoneEl.value = this.formatUserPhone(user.phone || user.phone_display) || '';
    }
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
    const acctInfo = $('settingsAccountInfo');
    if (acctInfo) {
      const phoneLabel = this.formatUserPhone(user.phone || user.phone_display);
      const parts = [
        user.name || user.email || 'User',
        user.email ? `(${user.email})` : null,
        user.id != null && user.id !== '' ? `· #${user.id}` : null,
        phoneLabel ? `· ${phoneLabel}` : null,
      ].filter(Boolean);
      acctInfo.textContent = `Signed in as ${parts.join(' ')}`;
    }
  },

  bindProfileForm() {
    const form = $('profileForm');
    if (!form || form.dataset.bound) return;
    form.dataset.bound = '1';
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('profileFormError');
      const submitBtn = $('profileFormSubmit');
      const name = $('profileName')?.value?.trim();
      const phone = $('profilePhone')?.value?.trim() ?? '';

      if (!name) {
        const msg = 'Name is required';
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.remove('hidden');
        }
        this.toast(msg, 'error');
        return;
      }

      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
      if (submitBtn) submitBtn.disabled = true;

      try {
        const data = window.EisyServices?.account?.updateProfile
          ? await window.EisyServices.account.updateProfile({ name, phone })
          : await Auth.api('PATCH', '/api/user/profile', { name, phone });

        const nextUser = data.user || {};
        if (Auth.user) {
          Auth.setSession({
            sessionToken: Auth.sessionToken,
            user: { ...Auth.user, ...nextUser },
            pinToken: Auth.pinToken,
          });
        }
        this.updateProfileFormUI();
        if ($('sumName')) $('sumName').textContent = nextUser.name || name;
        if ($('sumPhone')) {
          $('sumPhone').textContent = this.formatUserPhone(nextUser.phone || nextUser.phone_display) || '—';
        }
        if ($('sumEmail')) $('sumEmail').textContent = nextUser.email || Auth.user?.email || '—';
        if ($('headerUser')) $('headerUser').textContent = nextUser.name || Auth.user?.name || '';
        this.toast(data.message || 'Profile updated', 'ok');
        this.log('Profile updated', 'ok');
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message || 'Failed to update profile';
          errEl.classList.remove('hidden');
        }
        this.toast(err.message || 'Failed to update profile', 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  },

  updateChangePasswordUI() {
    const hint = $('changePasswordHint');
    const currentField = $('currentPassword');
    if (!hint || !currentField) return;
    const hasPassword = Boolean(Auth.user?.has_password);
    hint.textContent = hasPassword
      ? 'Update your account password (minimum 6 characters).'
      : 'Set your account password (minimum 6 characters). Leave current password blank if you have not set one yet.';
    currentField.required = hasPassword;
  },

  bindChangePasswordForm() {
    const form = $('changePasswordForm');
    if (!form || form.dataset.bound) return;
    form.dataset.bound = '1';
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('changePasswordError');
      const submitBtn = $('changePasswordSubmit');
      const currentPassword = $('currentPassword')?.value || '';
      const newPassword = $('newPassword')?.value || '';
      const confirmPassword = $('confirmPassword')?.value || '';
      const hasPassword = Boolean(Auth.user?.has_password);

      const clientErr = this.validatePasswordClient(newPassword, confirmPassword, currentPassword, hasPassword);
      if (clientErr) {
        if (errEl) {
          errEl.textContent = clientErr;
          errEl.classList.remove('hidden');
        }
        this.toast(clientErr, 'error');
        return;
      }
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }

      if (submitBtn) submitBtn.disabled = true;
      try {
        const data = await Auth.changePassword({
          currentPassword,
          newPassword,
          confirmPassword,
        });
        form.reset();
        this.toast(data.message || 'Password updated successfully', 'ok');
        this.log('Account password updated', 'ok');
        if (Auth.user) {
          Auth.setSession({
            sessionToken: Auth.sessionToken,
            user: { ...Auth.user, has_password: true },
            pinToken: Auth.pinToken,
          });
        }
        this.updateChangePasswordUI();
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message;
          errEl.classList.remove('hidden');
        }
        this.toast(err.message || 'Failed to update password', 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
  },

  showDevOtp(data, inputId) {
    const otp = data?.dev_otp;
    console.log('[Dashboard] showDevOtp', { otp, inputId, data });
    if (!otp) {
      console.warn('[Dashboard] No dev_otp in response — check DEV_SHOW_OTP env');
      return;
    }
    $('devOtpCode').textContent = otp;
    $('devOtpHint').textContent = data.dev_message || 'Auto-filled for testing';
    $('devOtpBanner').classList.remove('hidden');
    const input = $(inputId);
    if (input) {
      input.value = otp;
      input.focus();
    }
  },

  hideDevOtp() {
    $('devOtpBanner').classList.add('hidden');
  },

  bindDashboardForms() {
    this.renderPortalHeaderNav();
    this.syncCardsApplyCtas();
    if (this._portal === 'instant') {
      this.mountInstantAppUi();
    }

    $('issueCardForm') && ($('issueCardForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const data = await Auth.api('POST', '/api/admin/issue-card', {
          card_number: $('cardNumber').value.trim(),
          exp_date: $('expDate').value.trim(),
          cvv: $('cvv').value.trim(),
          card_holder_name: $('holderName').value.trim(),
        }, { sensitive: true });
        showOutput('issueCardOutput', data);
        this.log('Card issued/updated', 'ok');
        this.loadWallet();
        this.loadAllCards();
      } catch (err) {
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
        showOutput('issueCardOutput', err.message, true);
        this.log(err.message, 'error');
      }
    });

    const btnLoadCard = $('btnLoadCard');
    if (btnLoadCard) btnLoadCard.onclick = () => this.loadAllCards({ forceRefresh: true });
    $('btnShowCardDetails')?.addEventListener('click', () => this.openCardDetailsForActiveCard());
    $('cardStatusHero')?.addEventListener('click', () => {
      if (!this.allCards.length) return;
      this.openCardDetailModal(this.activeCardIndex);
    });

    if ($('depositForm')) {
      $('depositForm').onsubmit = async (e) => {
        e.preventDefault();
        this.toast('MMK deposits are no longer available. Top up with USDT (TRC20).', 'error');
        this.switchDepositTab('usdt');
      };
    }

    if ($('depositSubmitForm')) {
      $('depositSubmitForm').onsubmit = async (e) => {
        e.preventDefault();
      };
    }

    $('depositScreenshot')?.addEventListener('change', () => this.previewDepositScreenshot());
    $('btnClearScreenshot')?.addEventListener('click', () => this.clearDepositScreenshotPreview());
    $('btnExpandProofPreview')?.addEventListener('click', () => {
      if (!this._proofPreviewUrl || !this._proofPreviewType) return;
      this.openProofLightbox(this._proofPreviewUrl, this._proofPreviewName, this._proofPreviewType);
    });

    $('btnCopyRef')?.addEventListener('click', () => {
      const ref = $('refCodeDisplay')?.textContent;
      if (!ref) return;
      navigator.clipboard.writeText(ref);
      this.log('Ref code copied', 'ok');
    });

    this.bindDepositTabs();
    this.bindUsdtTopUpModal();
    this.bindUsdtDepositForms();
    this.bindP2pMarket();
    this.bindP2pBuyModal();
    this.bindP2pSellModal();
    this.bindP2pPostAdModal();
    this.bindKycModal();

    $('btnLoadTx')?.addEventListener('click', () => this.loadTransactions());
    $('btnLoadDeposits')?.addEventListener('click', () => this.loadDepositHistory());
    $('btnLoadCardReloads')?.addEventListener('click', () => this.loadReloadHistory());

    const supportForm = $('supportForm');
    if (supportForm) supportForm.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await Auth.api('POST', '/api/support/threads', {
          subject: $('supportSubject').value.trim() || 'Support request',
          category: $('supportCategory')?.value || 'mmk_payouts',
          priority: $('supportPriority')?.value || 'medium',
          message: $('supportMessage').value.trim(),
        });
        $('supportMessage').value = '';
        this.log('Support ticket created', 'ok');
        this.loadSupportThreads();
      } catch (err) {
        this.log(err.message, 'error');
      }
    };
  },

  /**
   * Legacy hub screen. Returns immediately because the hub gateway is off.
   * Sign-in stays available from Account, not as a full-page wall.
   */
  presentHubHome() {
    if (!this.isHubGateway()) return;
    const authScreen = $('authScreen');
    const dashboardScreen = $('dashboardScreen');
    if (authScreen) authScreen.classList.add('hidden');
    if (dashboardScreen) dashboardScreen.classList.remove('hidden');
    $('backToDashboardBtn')?.classList.add('hidden');
    document.documentElement.classList.toggle('has-session', Auth.isLoggedIn());
    this.applyHubGateway();
    this.renderPortalHubChooser();
    this.renderPortalHeaderNav();
    this.initNavigationIfNeeded();
    this.syncHubAccountMenu(Auth.isLoggedIn());
    if (Auth.isLoggedIn()) this.applySessionUserToUI();
    this.endHydration();
    if (typeof AppNav !== 'undefined') {
      AppNav.navigate('home', { pushHash: true, replace: true });
    }
    const heading = document.querySelector('.header .page-heading');
    const homeTitle = document.querySelector('[data-page-title="home"]');
    if (heading && homeTitle) heading.textContent = homeTitle.textContent.trim();
  },

  showHubSignIn() {
    if (!this.isHubGateway()) return;
    const authScreen = $('authScreen');
    const dashboardScreen = $('dashboardScreen');
    if (dashboardScreen) dashboardScreen.classList.add('hidden');
    if (authScreen) authScreen.classList.remove('hidden');
    document.documentElement.classList.remove('has-session');
    $('backToDashboardBtn')?.classList.remove('hidden');
    window.scrollTo(0, 0);
  },

  syncHubAccountMenu(loggedIn) {
    document.querySelectorAll('[data-account-auth="in"]').forEach((el) => {
      el.classList.toggle('hidden', loggedIn);
    });
    document.querySelectorAll('[data-account-auth="out"]').forEach((el) => {
      el.classList.toggle('hidden', !loggedIn);
    });
    const label = document.querySelector('#accountMenuToggle .account-menu-toggle-label');
    if (!label || !this.isHubGateway()) return;
    const key = loggedIn ? 'account_menu' : 'account_sign_in';
    label.setAttribute('data-i18n', key);
    label.textContent = typeof t === 'function' ? t(key) : (loggedIn ? 'Account' : 'Sign in');
  },

  refreshAuthUI() {
    const loggedIn = Auth.isLoggedIn();
    const authScreen = $('authScreen');
    const dashboardScreen = $('dashboardScreen');

    document.documentElement.classList.toggle('has-session', loggedIn);

    // Root (/) opens the Dashboard and keeps the login gate.
    if (authScreen) authScreen.classList.toggle('hidden', loggedIn);
    if (dashboardScreen) dashboardScreen.classList.toggle('hidden', !loggedIn);

    if (!loggedIn) {
      this.clearCardsCache();
      this.clearWalletCache();
      this.allCards = [];
      this.walletUsdt = null;
      this.walletUsdtLocked = null;
      this.setBalanceLoading(false);
      this.setCardsLoading(false);
      this.endHydration();
      this.showIdleLogoutNotice();
      if (window.location.hash && !window.location.hash.startsWith('#admin')) {
        this._savedRouteHash = window.location.hash;
        history.replaceState(null, '', window.location.pathname + window.location.search);
      }
      return;
    }

    // Start hydration BEFORE nav init so the initial home onChange
    // does not race bootstrap and double-fetch wallet/deposits.
    const hydrateToken = this.beginHydration();
    this.initNavigationIfNeeded();
    if (this._savedRouteHash) {
      const savedPage = String(this._savedRouteHash).replace(/^#/, '').trim();
      this._savedRouteHash = null;
      const savedTarget = savedPage
        && document.querySelector(`#userAppShell .app-page[data-page="${savedPage}"]`);
      if (savedTarget && typeof AppNav !== 'undefined') {
        AppNav.navigate(savedPage, { pushHash: true, forceReload: true });
      }
    } else {
      this.syncRouteFromHash();
    }
    this.applySessionUserToUI();
    window.EisyPush?.sync?.().catch(() => {});

    const finishHydration = () => this.endHydration(hydrateToken);
    const hydrationSafety = setTimeout(finishHydration, 5000);

    const bootstrap = async () => {
      await this.ensureSessionUser().catch(() => null);
      this.updateProfileFormUI();

      const cachedCards = !Auth.needsPinUnlock() && this.applyCachedCardsIfAvailable();
      const cachedWallet = !Auth.needsPinUnlock() && this.applyCachedWallet();
      if (!cachedWallet && !Auth.needsPinUnlock()) this.setBalanceLoading(true);
      if (!cachedCards && !Auth.needsPinUnlock()) this.setCardsLoading(true);

      if (Auth.needsPinUnlock()) {
        const needsSetup = !Auth.user?.has_pin;
        if (needsSetup) {
          this.openPinSetupModal();
          $('pinUnlockModal')?.classList.add('hidden');
        } else {
          this.openPinUnlockModal();
          $('pinSetupModal')?.classList.add('hidden');
        }
        this.applyCachedCardsIfAvailable();
        this.setBalanceLoading(false);
        this.setCardsLoading(false);
        this.setHomeWalletBalanceDisplay('🔒 Locked');
      } else {
        $('pinUnlockModal')?.classList.add('hidden');
        $('pinSetupModal')?.classList.add('hidden');
      }

      if ($('sumName') && $('sumName').textContent === '—' && Auth.user?.name) {
        $('sumName').textContent = Auth.user.name;
      }

      // Home-critical path: local balance and local cards in parallel.
      // The Tron scan and an empty-list Pago import follow without blocking paint.
      const cardsReady = Auth.needsPinUnlock()
        ? Promise.resolve()
        : this.loadAllCards({ preserveSelection: true, silent: true });
      await Promise.allSettled([
        Auth.needsPinUnlock() ? Promise.resolve() : this.loadWallet({ force: true, fast: true }),
        cardsReady,
      ]);
      this.loadDepositHistory().catch(() => {});
      if (!Auth.needsPinUnlock()) {
        clearTimeout(this._walletDeepScanTimer);
        this._walletDeepScanTimer = setTimeout(() => {
          if (document.hidden || Auth.needsPinUnlock()) return;
          this.loadWallet({ force: true, silent: true }).catch(() => {});
        }, 2500);
        if (!(this.allCards || []).length) {
          this.loadAllCards({ preserveSelection: true, silent: true, reconcilePago: true })
            .finally(() => this.setCardsLoading(false));
        } else {
          this.setCardsLoading(false);
        }
      }
      this.loadCardPricing().catch(() => {});
    };

    bootstrap()
      .catch((err) => console.warn('[Dashboard] refresh bootstrap:', err.message))
      .finally(() => {
        clearTimeout(hydrationSafety);
        finishHydration();
      });

    this.updateHomeRateSummary();
    this.populateReloadCardSelect();
    this.updateChangePasswordUI();
    this.bindSupabaseUserRealtime();
    this.renderPortalHubChooser();

    if (typeof AppNav !== 'undefined' && AppNav.currentPage == null) {
      const hashPage = AppNav.pageFromHash?.();
      const fallback = this.portalDefaultPage();
      // Ignore hash targets that were removed by portal isolation.
      const pageExists = hashPage
        && document.querySelector(`.app-page[data-page="${hashPage}"]`);
      AppNav.navigate(pageExists ? hashPage : fallback, {
        pushHash: !pageExists,
        replace: true,
      });
    }
  },

  bindInstantCardUi() {
    this.renderPortalHeaderNav();
    this.syncCardsApplyCtas();
    if (this._portal === 'instant') {
      this.mountInstantAppUi();
    }
  },

  clearCardViewHosts() {
    [
      'cardsApplyCta',
      'instantAppPageHost',
      'instantCardPageHost',
    ].forEach((id) => {
      const el = $(id);
      if (!el) return;
      // Keep My Cards CTA mount; clear exclusive Instant content hosts only.
      if (id === 'cardsApplyCta') return;
      if (id.includes('Shell') || id.includes('Host')) el.innerHTML = '';
    });
  },

  buildCardViewContexts() {
    const self = this;
    const shared = {
      t: typeof t === 'function' ? t : undefined,
      toast: (msg, type) => self.toast(msg, type),
      formatUsdt: (n) => self.formatUsdt(n),
      openPinUnlock: () => self.openPinUnlockModal(),
      openUsdtTopUp: () => self.openUsdtTopUpModal(),
      openUsdtWithdraw: () => {
        if (typeof self.openWithdrawModal === 'function') self.openWithdrawModal();
        else $('btnOpenWithdrawUsdt')?.click();
      },
      userName: self.user?.name || Auth.user?.name || '',
      isKycVerified: () => self.isKycVerified(),
    };

    const instantCtx = {
      ...shared,
      getUsdtWalletBalance: () => Number(self.walletUsdt ?? self.cardFundingWallets?.instant?.balance_usdt ?? 0),
      getMasterBalance: () => Number(self.walletUsdt ?? self.cardFundingWallets?.instant?.balance_usdt ?? 0),
      getMasterDepositAddresses: () => self._usdtWalletCache?.deposit_addresses || null,
      setMasterDepositAddresses: (addrs) => {
        self._usdtWalletCache = {
          ...(self._usdtWalletCache || {}),
          deposit_addresses: Array.isArray(addrs) ? addrs : [],
        };
      },
      setUsdtBalanceFromOverview: (data) => {
        if (!data) return;
        if (data.balance_usdt != null || data.available_usdt != null) {
          self.walletUsdt = Number(data.available_usdt ?? data.balance_usdt);
        }
        if (data.balance_usdt_locked != null || data.locked_usdt != null) {
          self.walletUsdtLocked = Number(data.locked_usdt ?? data.balance_usdt_locked ?? 0);
        }
        self.syncModeScopedHomeWallets?.();
        EisyComponents?.instantAppView?.renderBalance?.(self.buildCardViewContexts().instantCtx);
      },
      refreshUsdtWallet: async () => {
        await self.loadWallet({ force: false });
        await self.loadUsdtWalletPage?.(false)?.catch?.(() => {});
        return self.walletUsdt;
      },
      loadTronHdDeposit: () => self.loadTronHdDepositAddress(),
      onIssued: () => {
        self.loadWallet();
        self.loadUsdtWalletPage?.(true);
      },
    };

    return {
      ...shared,
      instantCtx,
    };
  },

  mountInstantAppUi() {
    const comps = (typeof EisyComponents !== 'undefined') ? EisyComponents : null;
    if (!comps?.instantAppView) {
      console.warn('[Dashboard] TRON wallet view not loaded');
      return;
    }

    this.clearCardViewHosts();
    const ctx = this.buildCardViewContexts();
    this.renderPortalHeaderNav();
    this.syncCardsApplyCtas();

    if (!$('instantAppPageHost')) return;
    comps.instantAppView.mount($('instantAppPageHost'), { replace: true });
    comps.instantAppView.bind(ctx.instantCtx);
    comps.instantAppView.activate(ctx.instantCtx);
    document.documentElement.setAttribute('data-app-mode', 'instant');
  },

  mountInstantCardFallbackUi() {
    const comps = (typeof EisyComponents !== 'undefined') ? EisyComponents : null;
    if (comps?.instantAppView) return this.mountInstantAppUi();
    console.warn('[Dashboard] TRON wallet view not loaded');
  },

  enterInstantCardPage({ force = false } = {}) {
    this.loadWallet({ force: false }).catch(() => {});
    this.mountInstantAppUi();
  },

  async loadCardPricing({ force = false } = {}) {
    if (!Auth.isLoggedIn()) return;
    if (!force && this.cardPricing && this._isFresh('pricing')) {
      this.renderRatesPage();
      this.updateHomeRateSummary();
      return;
    }
    return this._withInflight('pricing', async () => {
      try {
        const data = await Auth.api('GET', '/api/user/pricing');
        const pricing = data.pricing || data;
        this.cardPricing = {
          ...(this.cardPricing || {}),
          ...pricing,
          rate_effective_date: pricing.rate_effective_date
            || data.current_rate?.effective_date
            || this.cardPricing?.rate_effective_date,
          withdrawal_fees: {
            ...(pricing.withdrawal_fees || {}),
            ...(this.withdrawalFees || {}),
          },
        };
        this._markFetched('pricing');
        this.renderRatesPage();
        this.updateHomeRateSummary();
      } catch (err) {
        console.warn('[Dashboard] card pricing:', err.message);
      }
    }, { force });
  },

  updateCardPricingBreakdown() {
    const p = this.cardPricing;
    if (!p) return;

    const initial = parseFloat($('cardInitialLoad')?.value) || 0;
    const providerCreate = Number(p.create_fee_usd);
    const createFee = Number.isFinite(providerCreate) && providerCreate >= 0 ? providerCreate : 2;
    const platformIssuance = Number(p.card_issuance_fee_usd) || 0;
    const issuanceFee = Math.round((createFee + platformIssuance) * 100) / 100;
    const schedule = p.fee_schedule || {};
    const threshold = Number(schedule.fund_fee_threshold_usd) || 100;
    const flatFund = Number(schedule.fund_fee_flat_usd);
    const pctFund = Number(schedule.fund_fee_percent);
    let fundingFee = 0;
    if (initial > 0) {
      if (initial < threshold) {
        fundingFee = Number.isFinite(flatFund) ? flatFund : 1;
      } else {
        const pct = Number.isFinite(pctFund) ? pctFund : 1;
        fundingFee = Math.round((initial * pct / 100) * 100) / 100;
      }
    }
    const processingFee = Number(p.card_processing_fee_usd);
    const processingFeeUsd = Number.isFinite(processingFee) && processingFee >= 0 ? processingFee : 1.5;
    const totalUsd = Math.round((initial + issuanceFee + fundingFee + processingFeeUsd) * 100) / 100;
    const totalUsdt = totalUsd;

    if ($('pbInitialLoad')) $('pbInitialLoad').textContent = `$${initial.toFixed(2)}`;
    if ($('pbIssuanceFee')) $('pbIssuanceFee').textContent = `$${issuanceFee.toFixed(2)}`;
    if ($('pbFundingFee')) $('pbFundingFee').textContent = `$${fundingFee.toFixed(2)}`;
    if ($('pbProcessingFee')) $('pbProcessingFee').textContent = `$${processingFeeUsd.toFixed(2)}`;
    if ($('pbTotalUsd')) $('pbTotalUsd').textContent = `$${totalUsd.toFixed(2)}`;
    if ($('pbTotalUsdt')) $('pbTotalUsdt').textContent = `${totalUsdt.toFixed(2)} USDT`;
    if ($('pbUsdtRow')) $('pbUsdtRow').classList.remove('hidden');
    if ($('pbRateLabel')) {
      $('pbRateLabel').textContent = typeof t === 'function'
        ? t('usdt_parity_rate')
        : '1 USDT ≈ 1 USD';
    }

    this.cardPricing = {
      ...(this.cardPricing || {}),
      initial_load_usd: initial,
      create_fee_usd: createFee,
      funding_fee_usd: fundingFee,
      platform_issuance_fee_usd: platformIssuance,
      issuance_fee_usd: issuanceFee,
      funding_fee_usd: fundingFee,
      processing_fee_usd: processingFeeUsd,
      total_usd_required: totalUsd,
      total_usdt: totalUsdt,
      payment_currency: 'USDT',
      payment_wallet: 'usdt',
      mmk_wallet_allowed: false,
      exchange_rate_applied: false,
    };
    this.updateCardWalletHint();
  },

  formatPricingReceiptHtml(breakdown, refCode, extra) {
    if (!breakdown) return '';
    const usdtTotal = breakdown.total_usdt ?? breakdown.total_usd_required;
    return `
      <h4>${extra?.title || 'Payment Summary'}</h4>
      <div class="pricing-row"><span>Initial Card Load</span><strong>$${Number(breakdown.initial_load_usd).toFixed(2)}</strong></div>
      <div class="pricing-row"><span>+ Card Issuance Fee</span><strong>$${Number(breakdown.issuance_fee_usd || 0).toFixed(2)}</strong></div>
      <div class="pricing-row"><span>+ Funding Fee</span><strong>$${Number(breakdown.funding_fee_usd || 0).toFixed(2)}</strong></div>
      <div class="pricing-row"><span>+ Processing Fee</span><strong>$${Number(breakdown.processing_fee_usd ?? 1.5).toFixed(2)}</strong></div>
      <div class="pricing-row pricing-total"><span>= Total USD Required</span><strong>$${Number(breakdown.total_usd_required).toFixed(2)}</strong></div>
      <div class="pricing-row pricing-usdt"><span>Total Payable (USDT)</span><strong>${Number(usdtTotal).toFixed(2)} USDT</strong></div>
      ${refCode ? `<p class="receipt-ref">Ref: ${refCode}</p>` : ''}
      ${extra?.note ? `<p class="hint">${extra.note}</p>` : ''}
    `;
  },

  renderCardRequestReceipt(data) {
    const el = $('cardRequestReceipt');
    if (!el || !data.pricing_breakdown) return;
    el.classList.remove('hidden');
    el.innerHTML = this.formatPricingReceiptHtml(
      data.pricing_breakdown,
      data.payment_instructions?.ref_code || data.deposit?.ref_code,
      {
        title: data.issued ? 'Card Issued' : 'Card Purchase',
        note: data.message || 'Paid from USDT wallet.',
      }
    );
  },

  renderDepositReceiptSummary(deposit, breakdown) {
    const el = $('depositReceiptSummary');
    if (!el) return;
    const p = breakdown || deposit?.pricing_breakdown;
    if (!p) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    el.classList.remove('hidden');
    el.innerHTML = this.formatPricingReceiptHtml(p, deposit?.ref_code, {
      title: deposit?.purpose === 'card_issuance' ? 'Legacy Card Deposit (closed)' : 'Deposit Summary',
      note: deposit?.purpose === 'card_issuance'
        ? 'New cards are issued via USDT wallet only. This is a historical MMK deposit record.'
        : 'Include this reference in your KBZPay/WavePay payment note.',
    });
  },

  getActiveCards() {
    return (this.allCards || []).filter((c) => this.isCardActive(c) && c.card_number);
  },

  cardReloadLabel(card) {
    const last4 = card.last4 || '????';
    return `**** **** **** ${last4} (Active)`;
  },

  populateReloadCardSelect(preselectedId) {
    const select = $('reloadCardSelect');
    if (!select) return;

    const active = this.getActiveCards();
    if (!active.length) {
      select.innerHTML = '<option value="">No active cards — apply for a card first</option>';
      select.disabled = true;
      return;
    }

    select.disabled = false;
    const pre = preselectedId != null ? String(preselectedId) : select.value;
    select.innerHTML = '<option value="">— Select an active card —</option>' +
      active.map((c) => {
        const label = this.cardReloadLabel(c);
        return `<option value="${c.id}">${label}${c.is_primary ? ' · Primary' : ''}</option>`;
      }).join('');

    if (pre && active.some((c) => String(c.id) === pre)) {
      select.value = pre;
    } else if (this.isCardActive(this.allCards[this.activeCardIndex])) {
      select.value = String(this.allCards[this.activeCardIndex].id);
    }

    this.updateReloadPreview();
  },

  calculateReloadPreviewUsdtClient(amountUsdt) {
    const p = this.cardPricing;
    if (!p || amountUsdt == null || amountUsdt === '') return null;

    const topUp = parseFloat(amountUsdt);
    const feePercent = Number(p.card_reload_fee_percent ?? 0);
    const feeFixed = Number(p.card_reload_fee_usd ?? 0);
    const feeMinimum = Number(p.card_reload_fee_minimum_usd ?? 0);
    const additive = (Number.isFinite(feeFixed) ? feeFixed : 0) + (topUp * (Number.isFinite(feePercent) ? feePercent : 0) / 100);
    const fee = Math.max(additive, Number.isFinite(feeMinimum) ? feeMinimum : 0);
    const minUsdt = p.minimum_usdt_reload ?? 5;

    if (!Number.isFinite(topUp) || topUp <= 0) return null;

    const topUpUsd = Math.round(topUp * 100) / 100;
    const reloadFeeUsd = Math.round(fee * 100) / 100;
    const totalWalletUsdt = Math.round((topUpUsd + reloadFeeUsd) * 100) / 100;

    return {
      top_up_usd: topUpUsd,
      deposit_usdt: totalWalletUsdt,
      total_wallet_usd: totalWalletUsdt,
      reload_fee_usd: reloadFeeUsd,
      net_usd_to_card: topUpUsd,
      below_min: topUpUsd < minUsdt,
      min_usdt: minUsdt,
      payment_currency: 'USDT',
    };
  },

  updateReloadPreview() {
    const select = $('reloadCardSelect');
    const cardId = select?.value;
    const card = this.getActiveCards().find((c) => String(c.id) === String(cardId));
    const preview = this.calculateReloadPreviewUsdtClient($('reloadAmountUsdt')?.value);

    const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };

    set('reloadPreviewCard', card ? this.cardReloadLabel(card) : '—');
    set('reloadPreviewTopUp', preview ? `$${preview.top_up_usd.toFixed(2)} USDT` : '—');
    set('reloadPreviewFee', preview ? `$${preview.reload_fee_usd.toFixed(2)}` : '—');
    set('reloadPreviewTotal', preview ? `$${preview.total_wallet_usd.toFixed(2)} USDT` : '—');

    const receive = $('reloadPreviewReceive');
    if (receive) {
      if (!card) {
        receive.textContent = 'Select a target card to see your reload summary.';
        receive.className = 'reload-preview-receive';
      } else if (preview?.below_min) {
        receive.textContent = `Minimum top-up is $${preview.min_usdt.toFixed(2)} USDT.`;
        receive.className = 'reload-preview-receive';
        receive.style.background = 'var(--warning-bg)';
        receive.style.borderColor = 'var(--warning-border)';
        receive.style.color = '#fcd34d';
      } else if (preview) {
        receive.textContent = `Pending admin approval — $${preview.top_up_usd.toFixed(2)} USD will be added to ${this.cardReloadLabel(card)} once approved.`;
        receive.className = 'reload-preview-receive';
        receive.style.background = '';
        receive.style.borderColor = '';
        receive.style.color = '';
      } else {
        receive.textContent = 'Enter a top-up amount to preview your reload summary.';
      }
    }

    const submitBtn = $('btnSubmitReload');
    if (submitBtn) {
      submitBtn.disabled = !card || !preview || preview.below_min;
    }
    this.updateReloadWalletHint();
  },

  toggleReloadAmountFields() {
    this.updateReloadPreview();
  },

  openReloadModal(preselectedCardId) {
    this.populateReloadCardSelect(preselectedCardId);
    this.populateReloadPaymentMethodOptions();
    $('reloadCardForm')?.classList.remove('hidden');
    if ($('reloadOutput')) $('reloadOutput').textContent = '';
    $('reloadCardModal')?.classList.remove('hidden');
    this.updateReloadPreview();
  },

  closeReloadModal() {
    $('reloadCardModal')?.classList.add('hidden');
  },

  closeReloadModalAndReset() {
    this.closeReloadModal();
    this.resetReloadModalForm();
  },

  async loadWithdrawalFees({ force = false } = {}) {
    if (!Auth.isLoggedIn()) return;
    if (!force && this.withdrawalFees && this._isFresh('withdrawalFees')) return;
    return this._withInflight('withdrawalFees', async () => {
    try {
      const data = await (window.EisyServices?.withdrawal?.getFees
        ? window.EisyServices.withdrawal.getFees()
        : Auth.api('GET', '/api/withdrawal/fees'));
      const rawFees = data.fees || data;
      this.withdrawalFees = {
        ...rawFees,
        minimum_usdt_withdrawal: data.minimum_usdt_withdrawal ?? rawFees.minimum_usdt_withdrawal,
        minimum_mmk_withdrawal: data.minimum_mmk_withdrawal ?? rawFees.minimum_mmk_withdrawal,
        mmk_to_usd_rate: data.mmk_to_usd_rate ?? rawFees.mmk_to_usd_rate,
        payment_service_fee_percent: data.payment_service_fee_percent ?? rawFees.payment_service_fee_percent,
        payment_service_fee_minimum_usdt: data.payment_service_fee_minimum_usdt ?? rawFees.payment_service_fee_minimum_usdt,
        payment_service_fee_mode: data.payment_service_fee_mode ?? rawFees.payment_service_fee_mode,
        withdrawal_service_fee_percent:
          data.withdrawal_service_fee_percent
          ?? rawFees.withdrawal_service_fee_percent
          ?? data.payment_service_fee_percent
          ?? rawFees.payment_service_fee_percent,
        withdrawal_service_fee_fixed_usdt:
          data.withdrawal_service_fee_fixed_usdt
          ?? rawFees.withdrawal_service_fee_fixed_usdt
          ?? data.payment_service_fee_fixed_usdt
          ?? rawFees.payment_service_fee_fixed_usdt
          ?? 0,
        payment_service_fee_fixed_usdt:
          data.payment_service_fee_fixed_usdt
          ?? rawFees.payment_service_fee_fixed_usdt
          ?? 0,
        withdrawal_service_fee_minimum_usdt:
          data.withdrawal_service_fee_minimum_usdt
          ?? rawFees.withdrawal_service_fee_minimum_usdt
          ?? data.payment_service_fee_minimum_usdt
          ?? rawFees.payment_service_fee_minimum_usdt,
        withdrawal_service_fee_mode:
          data.withdrawal_service_fee_mode
          ?? rawFees.withdrawal_service_fee_mode
          ?? data.payment_service_fee_mode
          ?? rawFees.payment_service_fee_mode,
      };
      this._markFetched('withdrawalFees');
      if (this.cardPricing) {
        this.cardPricing.withdrawal_fees = {
          ...(this.cardPricing.withdrawal_fees || {}),
          ...this.withdrawalFees,
        };
      }
      this.renderRatesPage();
      this.updateWithdrawUsdtHint();
      const min = Number(this.withdrawalFees.minimum_usdt_withdrawal ?? 10);
      const minInput = $('withdrawAmountUsdt');
      if (minInput) minInput.min = min;
      const sellMinInput = $('sellUsdtAmount');
      if (sellMinInput) sellMinInput.min = min;
      const minHint = $('withdrawMinHint');
      if (minHint) minHint.textContent = `Minimum withdrawal: $${min.toFixed(2)} USDT`;
      const sellMinHint = $('sellUsdtMinHint');
      if (sellMinHint) sellMinHint.textContent = `Minimum withdrawal: $${min.toFixed(2)} USDT`;

      const minMmk = Number(this.withdrawalFees.minimum_mmk_withdrawal ?? 10000);
      const minMmkInput = $('withdrawAmountMmk');
      if (minMmkInput) minMmkInput.min = minMmk;
      const minMmkHint = $('withdrawMmkMinHint');
      if (minMmkHint) minMmkHint.textContent = `Minimum withdrawal: ${Math.round(minMmk).toLocaleString()} MMK`;

      this.updateWithdrawPreview();
      this.updateWithdrawMmkPreview();
      this.updateSellUsdtMmkPreview();
      this.syncWithdrawPayoutFields();
    } catch (err) {
      console.warn('[Dashboard] withdrawal fees:', err.message);
    }
    }, { force });
  },

  /** Refresh static withdraw hints with the live admin fee (never hardcode $2). */
  updateWithdrawUsdtHint() {
    const fees = this.withdrawalFees || {};
    const pct = Number(
      fees.withdrawal_service_fee_percent ?? fees.payment_service_fee_percent ?? 4
    );
    const hours = Number(fees.withdraw_processing_hours ?? 48);
    const feeSummary = Number.isFinite(pct)
      ? `${pct}% service fee`
      : 'service fee';
    const pageHint = document.querySelector('[data-i18n="withdraw_usdt_hint"]');
    if (pageHint) {
      delete pageHint.dataset.i18n;
      pageHint.textContent =
        `USDT withdrawals are reviewed and sent on TRON (TRC20) within ${hours} hours. `
        + `Service fee ${feeSummary}.`;
    }
    const methodHint = $('withdrawMethodHint');
    if (methodHint && !methodHint.dataset.i18nKeep) {
      // syncWithdrawPayoutFields will overwrite with method-specific copy when modal opens
    }
  },

  getWithdrawPayoutMethod() {
    const raw = String($('withdrawPayoutMethod')?.value || 'crypto').trim().toLowerCase();
    if (raw === 'bank') return 'bank';
    // Normalize payout method aliases to crypto (master-wallet TRC20).
    return 'crypto';
  },

  isWithdrawCryptoLikeMethod(method = this.getWithdrawPayoutMethod()) {
    return method === 'crypto';
  },

  syncWithdrawPayoutFields() {
    const method = this.getWithdrawPayoutMethod();
    const cryptoLike = this.isWithdrawCryptoLikeMethod(method);
    const cryptoFields = $('withdrawCryptoFields');
    const bankFields = $('withdrawBankFields');
    const walletInput = $('withdrawWalletAddress');
    const networkSelect = $('withdrawNetwork');
    const networkField = $('withdrawNetworkField');
    const methodHint = $('withdrawMethodHint');
    const submitBtn = $('btnSubmitWithdrawUsdt');

    if (cryptoFields) cryptoFields.classList.toggle('hidden', !cryptoLike);
    if (bankFields) bankFields.classList.toggle('hidden', method !== 'bank');
    if (walletInput) {
      walletInput.required = cryptoLike;
      walletInput.placeholder = 'T…';
    }
    if (networkSelect) {
      networkSelect.required = cryptoLike;
      Array.from(networkSelect.options).forEach((opt) => {
        opt.hidden = false;
        opt.disabled = false;
      });
    }
    if (networkField) {
      networkField.classList.toggle('hidden', !cryptoLike);
    }

    if (methodHint) {
      const fees = this.withdrawalFees || {};
      const pct = Number(
        fees.withdrawal_service_fee_percent ?? fees.payment_service_fee_percent ?? 4
      );
      const hours = Number(fees.withdraw_processing_hours ?? 48);
      const feeSummary = `${pct}% service fee`;
      // Do NOT re-attach data-i18n here — static i18n strings would overwrite the live fee.
      delete methodHint.dataset.i18n;
      if (method === 'crypto') {
        methodHint.textContent =
          `TRON (TRC20) payout. Fee: ${feeSummary}. Processed within ${hours} hours.`;
      } else {
        methodHint.textContent =
          `Convert USDT to MMK at the platform rate. Fee: ${feeSummary}. Bank transfer within ${hours} hours.`;
      }
    }

    if (submitBtn) {
      const t = window.EisyI18n?.t?.bind(window.EisyI18n);
      submitBtn.textContent = t ? t('btn_submit_withdraw') : 'Withdraw USDT';
      submitBtn.dataset.i18n = 'btn_submit_withdraw';
    }

    ['withdrawUsdtBankName', 'withdrawUsdtAccountName', 'withdrawUsdtAccountNumber'].forEach((id) => {
      const el = $(id);
      if (el) el.required = method === 'bank';
    });
    this.updateWithdrawPreview();
  },

  calculateWithdrawFeePreviewClient(amountUsdt, fees, { network, method } = {}) {
    if (!fees || !Number.isFinite(amountUsdt) || amountUsdt <= 0) return null;

    const net = String(network || 'TRC20').toUpperCase();
    const payoutMethod = method || (net === 'BANK' ? 'bank' : 'crypto');
    const isBank = net === 'BANK';

    // Prefer admin withdrawal_service_fee_* (mirrored as payment_service_fee_* by the API).
    // Legacy usdt_withdraw_fee_*_type=fixed must NOT override a live percent/min admin config.
    const hook = window.EisyHooks?.depositFees;
    let mode = String(
      fees.withdrawal_service_fee_mode
      || fees.payment_service_fee_mode
      || 'fixed_plus_percent'
    ).toLowerCase();
    let feePercent = Number(
      fees.withdrawal_service_fee_percent
      ?? fees.payment_service_fee_percent
      ?? 4
    );
    let minimumFee = Number(
      fees.withdrawal_service_fee_minimum_usdt
      ?? fees.payment_service_fee_minimum_usdt
      ?? 0
    );
    let fixedFee = Number(
      fees.withdrawal_service_fee_fixed_usdt
      ?? fees.payment_service_fee_fixed_usdt
      ?? 0
    );
    if (!Number.isFinite(fixedFee) || fixedFee < 0) fixedFee = 0;
    if (hook?.normalizeFeeMode) mode = hook.normalizeFeeMode(mode);
    else if (mode === 'max_percent_or_minimum' || mode === 'percent_with_minimum' || mode === 'legacy' || mode === 'max') {
      mode = 'max_percent_or_min';
    }

    // Only fall back to legacy per-network fixed fees when admin mode is explicitly fixed/off
    // OR when no withdrawal/payment service fee percent is present.
    const hasScopedPercent = Number.isFinite(
      Number(fees.withdrawal_service_fee_percent ?? fees.payment_service_fee_percent)
    );
    if (mode !== 'fixed_plus_percent' && (mode === 'fixed' || (!hasScopedPercent && mode !== 'off' && mode !== 'percent' && mode !== 'max_percent_or_min'))) {
      const feeAmountKey = isBank
        ? 'usdt_withdraw_fee_bank'
        : 'usdt_withdraw_fee_trc20';
      mode = 'fixed';
      feePercent = 0;
      minimumFee = Number(fees[feeAmountKey] ?? fees.payment_service_fee_minimum_usdt ?? 2);
    }

    const percentFee = Math.round(amountUsdt * feePercent) / 100;
    const additive = Math.round((fixedFee + percentFee) * 100) / 100;
    let feeUsdt = 0;
    if (mode === 'off') feeUsdt = 0;
    else if (mode === 'percent') feeUsdt = Math.round(percentFee * 100) / 100;
    else if (mode === 'fixed') feeUsdt = Math.round(minimumFee * 100) / 100;
    else if (mode === 'fixed_plus_percent') feeUsdt = Math.round(Math.max(additive, minimumFee) * 100) / 100;
    else feeUsdt = Math.round(Math.max(percentFee, minimumFee) * 100) / 100;
    const netUsdt = Math.round((amountUsdt - feeUsdt) * 100) / 100;
    const min = Number(fees.minimum_usdt_withdrawal ?? 10);
    const rate = Number(fees.mmk_to_usd_rate || 4500);
    const amountMmk = isBank ? Math.round(netUsdt * rate) : null;
    const usedMinimum = mode === 'max_percent_or_min' && percentFee < minimumFee;

    let feeLabel = 'No service fee';
    if (feeUsdt > 0) {
      if (mode === 'fixed_plus_percent') {
        if (minimumFee > additive + 0.0001) feeLabel = `min $${minimumFee.toFixed(2)}`;
        else if (fixedFee > 0) feeLabel = `$${fixedFee.toFixed(2)} + ${feePercent}% ($${feeUsdt.toFixed(2)})`;
        else feeLabel = `${feePercent}% ($${feeUsdt.toFixed(2)})`;
      } else if (mode === 'fixed') feeLabel = `fixed $${feeUsdt.toFixed(2)}`;
      else if (mode === 'percent' || feePercent === 4 || Number(fees.withdraw_markup_percent) === 4) {
        feeLabel = `${feePercent}% ($${feeUsdt.toFixed(2)})`;
      } else if (usedMinimum) feeLabel = `min $${minimumFee.toFixed(2)} (${feePercent}% = $${percentFee.toFixed(2)})`;
      else feeLabel = `${feePercent}% ($${feeUsdt.toFixed(2)})`;
    }

    const hours = Number(fees.withdraw_processing_hours ?? 48);
    return {
      payout_method: payoutMethod,
      network: net,
      amount_usdt: Math.round(amountUsdt * 100) / 100,
      fee_usdt: feeUsdt,
      net_usdt: netUsdt,
      fee_label: feeLabel,
      fee_percent: feePercent,
      fee_mode: mode,
      minimum_fee_usdt: minimumFee,
      used_minimum_fee: usedMinimum,
      exchange_rate: isBank ? rate : null,
      amount_mmk: amountMmk,
      minimum_usdt_withdrawal: min,
      below_minimum: amountUsdt < min,
      invalid_net: netUsdt <= 0 || (isBank && (!amountMmk || amountMmk <= 0)),
      processing_hours: hours,
      processing_label: `Processed within ${hours} hours`,
      payout_provider: fees.withdraw_payout_provider || 'platform',
    };
  },

  calculateWithdrawPreviewClient(amountUsdt) {
    const fees = this.withdrawalFees;
    if (!fees || !Number.isFinite(amountUsdt) || amountUsdt <= 0) return null;

    const method = this.getWithdrawPayoutMethod();
    const network = method === 'bank'
      ? 'BANK'
      : ($('withdrawNetwork')?.value || 'TRC20');
    return this.calculateWithdrawFeePreviewClient(amountUsdt, fees, { network, method });
  },

  updateWithdrawPreview() {
    const amount = parseFloat($('withdrawAmountUsdt')?.value);
    const preview = this.calculateWithdrawPreviewClient(amount);
    const method = this.getWithdrawPayoutMethod();
    const network = method === 'bank'
      ? 'BANK'
      : ($('withdrawNetwork')?.value || 'TRC20');

    if ($('withdrawPreviewNetwork')) {
      if (method === 'bank') {
        $('withdrawPreviewNetwork').textContent = 'Bank (USDT → MMK) · 48h';
      } else {
        $('withdrawPreviewNetwork').textContent = 'TRC20 (Tron) · 48h';
      }
    }

    const mmkRow = $('withdrawPreviewMmkRow');
    if (mmkRow) mmkRow.classList.toggle('hidden', method !== 'bank');

    if (!preview) {
      if ($('withdrawPreviewFee')) $('withdrawPreviewFee').textContent = '—';
      if ($('withdrawPreviewNet')) $('withdrawPreviewNet').textContent = '—';
      if ($('withdrawPreviewMmk')) $('withdrawPreviewMmk').textContent = '—';
      if ($('withdrawPreviewSummary')) $('withdrawPreviewSummary').textContent = 'Enter an amount to preview fees.';
      return;
    }

    if ($('withdrawPreviewFee')) $('withdrawPreviewFee').textContent = preview.fee_label;
    if ($('withdrawPreviewNet')) $('withdrawPreviewNet').textContent = `$${preview.net_usdt.toFixed(2)} USDT`;
    if ($('withdrawPreviewMmk') && preview.amount_mmk != null) {
      $('withdrawPreviewMmk').textContent = `${Math.round(preview.amount_mmk).toLocaleString()} MMK`;
    }

    const hours = preview.processing_hours || 48;
    let summary = method === 'bank'
      ? `Requested $${preview.amount_usdt.toFixed(2)} − ${preview.fee_label} = $${preview.net_usdt.toFixed(2)} USDT → ${Math.round(preview.amount_mmk || 0).toLocaleString()} MMK · processed within ${hours} hours.`
      : `Requested $${preview.amount_usdt.toFixed(2)} − ${preview.fee_label} = $${preview.net_usdt.toFixed(2)} on ${network} · processed within ${hours} hours.`;
    if (preview.below_minimum) summary = `Minimum withdrawal is $${preview.minimum_usdt_withdrawal.toFixed(2)} USDT.`;
    if (preview.invalid_net) summary = 'Amount too small after fee.';
    if ($('withdrawPreviewSummary')) $('withdrawPreviewSummary').textContent = summary;
  },


  /* ─── Scan Pay (DISABLED — QR → confirm → atomic USDT debit) ─── */
  openScanPayModal() {
    // Scan Pay is retired. Withdrawals use the 4% markup queue (48h).
    this.closeScanPayModal();
    this.toast?.('Scan Pay is disabled. Use Withdraw USDT instead.', 'error');
  },

  closeScanPayModal() {
    this.stopScanPayCamera();
    $('scanPayModal')?.classList.add('hidden');
    this._scanPayState = null;
  },

  _bindScanPayUiOnce() {
    if (this._scanPayBound) return;
    this._scanPayBound = true;
    $('scanPayModalClose')?.addEventListener('click', () => this.closeScanPayModal());
    $('btnScanPayDone')?.addEventListener('click', () => this.closeScanPayModal());
    $('btnScanPayChooseCamera')?.addEventListener('click', () => this._scanPayShowCameraPanel());
    $('btnScanPayStartCamera')?.addEventListener('click', () => this.startScanPayCamera());
    $('btnScanPayBackToChooser')?.addEventListener('click', () => this._scanPayShowChooser());
    $('btnScanPayRescan')?.addEventListener('click', () => {
      this._scanPayShowStep('scan');
      this._scanPayShowChooser();
    });
    $('btnScanPayConfirm')?.addEventListener('click', () => this.submitScanPay());
    $('scanPayImageInput')?.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) this.decodeScanPayImageFile(file);
      e.target.value = '';
    });
    $('scanPayModal')?.addEventListener('click', (e) => {
      if (e.target === $('scanPayModal')) this.closeScanPayModal();
    });
  },

  _scanPayShowChooser() {
    this.stopScanPayCamera();
    if (this._scanPayState) this._scanPayState.mode = 'chooser';
    $('scanPayChooser')?.classList.remove('hidden');
    $('scanPayCameraPanel')?.classList.add('hidden');
    this._scanPaySetUploadStatus('');
    const status = $('scanPayCameraStatus');
    if (status) status.textContent = 'Camera ready';
  },

  _scanPayShowCameraPanel() {
    if (this._scanPayState) this._scanPayState.mode = 'camera';
    $('scanPayChooser')?.classList.add('hidden');
    $('scanPayCameraPanel')?.classList.remove('hidden');
    this.startScanPayCamera().catch(() => {});
  },

  _scanPayShowStep(step) {
    const scan = $('scanPayStepScan');
    const confirm = $('scanPayStepConfirm');
    const result = $('scanPayStepResult');
    scan?.classList.toggle('hidden', step !== 'scan');
    confirm?.classList.toggle('hidden', step !== 'confirm');
    result?.classList.toggle('hidden', step !== 'result');
    if (step !== 'scan') this.stopScanPayCamera();
  },

  _scanPaySetError(msg) {
    const el = $('scanPayError');
    if (!el) return;
    if (!msg) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  },

  _scanPaySetUploadStatus(msg) {
    const el = $('scanPayUploadStatus');
    if (!el) return;
    if (!msg) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  },

  async startScanPayCamera() {
    const status = $('scanPayCameraStatus');
    const video = $('scanPayVideo');
    if (!video) return;
    $('scanPayChooser')?.classList.add('hidden');
    $('scanPayCameraPanel')?.classList.remove('hidden');
    this.stopScanPayCamera();
    if (status) status.textContent = 'Requesting camera permission…';
    if (!navigator.mediaDevices?.getUserMedia) {
      if (status) status.textContent = 'Camera not available — use Upload QR Image instead.';
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' } },
      });
      this._scanPayState = this._scanPayState || {};
      this._scanPayState.stream = stream;
      this._scanPayState.mode = 'camera';
      video.srcObject = stream;
      await video.play();
      if (status) status.textContent = 'Point your camera at a USDT payment QR code.';
      this._scanPayLoop();
    } catch (err) {
      if (status) {
        status.textContent = 'Camera blocked or unavailable — use Upload QR Image instead.';
      }
      console.warn('[scan-pay] camera', err.message);
    }
  },

  stopScanPayCamera() {
    const st = this._scanPayState;
    if (st?.raf) {
      cancelAnimationFrame(st.raf);
      st.raf = null;
    }
    if (st?.stream) {
      try { st.stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      st.stream = null;
    }
    const video = $('scanPayVideo');
    if (video) video.srcObject = null;
  },

  _scanPayLoop() {
    const st = this._scanPayState;
    const video = $('scanPayVideo');
    const canvas = $('scanPayCanvas');
    if (!st || !video || !canvas || video.readyState < 2) {
      if (st) st.raf = requestAnimationFrame(() => this._scanPayLoop());
      return;
    }
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w && h) {
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      this._decodeScanPayImageData(imageData).then((payload) => {
        if (payload) this.onScanPayPayload(payload);
        else if (this._scanPayState === st) {
          st.raf = requestAnimationFrame(() => this._scanPayLoop());
        }
      }).catch(() => {
        if (this._scanPayState === st) {
          st.raf = requestAnimationFrame(() => this._scanPayLoop());
        }
      });
      return;
    }
    st.raf = requestAnimationFrame(() => this._scanPayLoop());
  },

  async _decodeScanPayImageData(imageData, { tryInvert = false } = {}) {
    // Prefer BarcodeDetector when available (Chrome/Android).
    try {
      if (window.BarcodeDetector) {
        if (!this._barcodeDetector) {
          this._barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
        }
        const codes = await this._barcodeDetector.detect(imageData);
        if (codes && codes[0]?.rawValue) return String(codes[0].rawValue);
      }
    } catch (_) { /* fall through to jsQR */ }

    if (typeof window.jsQR === 'function') {
      const code = window.jsQR(imageData.data, imageData.width, imageData.height, {
        inversionAttempts: tryInvert ? 'attemptBoth' : 'dontInvert',
      });
      if (code?.data) return String(code.data);
    }
    return null;
  },

  _scanPayDrawScaled(bmp, maxSide) {
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(bmp, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  },

  async decodeScanPayImageFile(file) {
    this._scanPaySetError('');
    this._scanPaySetUploadStatus('Reading QR image…');
    this.stopScanPayCamera();
    try {
      if (!file || !String(file.type || '').startsWith('image/')) {
        throw new Error('Please choose an image file containing a QR code.');
      }
      if (typeof window.jsQR !== 'function' && !window.BarcodeDetector) {
        throw new Error('QR decoder is not loaded. Please refresh the page and try again.');
      }

      const bmp = await createImageBitmap(file);
      // Try a few sizes — gallery photos are often huge; downscaling helps jsQR.
      const candidates = [
        this._scanPayDrawScaled(bmp, 1200),
        this._scanPayDrawScaled(bmp, 800),
        this._scanPayDrawScaled(bmp, 1600),
      ];
      // Also keep native size if already reasonable.
      if (bmp.width <= 2000 && bmp.height <= 2000) {
        candidates.unshift(this._scanPayDrawScaled(bmp, Math.max(bmp.width, bmp.height)));
      }

      let payload = null;
      for (const imageData of candidates) {
        payload = await this._decodeScanPayImageData(imageData, { tryInvert: true });
        if (payload) break;
      }
      try { bmp.close?.(); } catch (_) { /* optional */ }

      if (!payload) {
        this._scanPaySetUploadStatus('');
        this._scanPaySetError('No QR code found in that image. Try a clearer, well-lit QR photo.');
        return;
      }
      this._scanPaySetUploadStatus('QR image decoded.');
      await this.onScanPayPayload(payload);
    } catch (err) {
      this._scanPaySetUploadStatus('');
      this._scanPaySetError(err.message || 'Could not read that image.');
    }
  },

  async onScanPayPayload(rawPayload) {
    if (!rawPayload || this._scanPayState?.paying) return;
    // Avoid re-processing the same frame payload repeatedly.
    if (this._scanPayState?.payload === rawPayload && !$('scanPayStepConfirm')?.classList.contains('hidden')) {
      return;
    }
    this.stopScanPayCamera();
    this._scanPaySetError('');
    try {
      const data = await Auth.api('POST', '/api/user/usdt-wallet/parse-qr', {
        payload: rawPayload,
      });
      const parsed = data.parsed || {};
      const address = parsed.destination_address;
      if (!address) throw new Error('QR did not contain a payment address');
      this._scanPayState = {
        ...(this._scanPayState || {}),
        payload: rawPayload,
        address,
        network: parsed.network || 'TRC20',
        amount: parsed.amount_usdt != null ? Number(parsed.amount_usdt) : null,
      };
      if ($('scanPayDestDisplay')) $('scanPayDestDisplay').textContent = address;
      if ($('scanPayNetworkDisplay')) $('scanPayNetworkDisplay').textContent = this._scanPayState.network;
      if ($('scanPayAmountInput')) {
        $('scanPayAmountInput').value = this._scanPayState.amount != null
          ? String(this._scanPayState.amount)
          : '';
        // Always allow confirm/edit — QR amount is a prefill, not a lock.
        $('scanPayAmountInput').readOnly = false;
      }
      const avail = this.walletUsdt != null ? Number(this.walletUsdt) : null;
      if ($('scanPayBalanceHint')) {
        $('scanPayBalanceHint').textContent = avail != null
          ? `Available balance: ${this.formatUsdt(avail)} USDT`
          : 'Confirm the amount to debit from your USDT wallet.';
      }
      this._scanPayShowStep('confirm');
    } catch (err) {
      this._scanPaySetError(err.message || 'Invalid payment QR');
      this._scanPayShowStep('scan');
      this.startScanPayCamera().catch(() => {});
    }
  },

  async submitScanPay() {
    // Scan Pay is retired; backend also returns 410 FEATURE_DISABLED.
    this.toast?.('Scan Pay is disabled. Use Withdraw USDT instead.', 'error');
    this.closeScanPayModal();
  },

  /* ─── User Pay (QR scan + receive — internal USDT transfer) ─── */
  bindUserPayUi() {
    if (this._userPayBound) return;
    this._userPayBound = true;
    this._userPayGuard = window.EisyHooks?.submitBusy?.createInFlightGuard?.()
      || this._createPagoCardRequestGuard();

    $('btnNavOpenUserPay')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.openUserPayModal();
    });
    $('userPayModalClose')?.addEventListener('click', () => this.closeUserPayModal());
    $('btnUserPayDone')?.addEventListener('click', () => this.closeUserPayModal());
    $('btnUserPayViewWallet')?.addEventListener('click', () => {
      this.closeUserPayModal();
      if (typeof AppNav !== 'undefined') AppNav.navigate('usdt-wallet', { pushHash: true });
    });
    $('userPayModal')?.addEventListener('click', (e) => {
      if (e.target === $('userPayModal')) this.closeUserPayModal();
    });
    $('btnUserPayTabScan')?.addEventListener('click', () => this.setUserPayTab('scan'));
    $('btnUserPayTabReceive')?.addEventListener('click', () => this.setUserPayTab('receive'));
    $('btnUserPayChooseCamera')?.addEventListener('click', () => this._userPayShowCameraPanel());
    $('btnUserPayStartCamera')?.addEventListener('click', () => this.startUserPayCamera());
    $('btnUserPayBackToChooser')?.addEventListener('click', () => this._userPayShowChooser());
    $('btnUserPayRescan')?.addEventListener('click', () => {
      this._userPayShowStep('scan');
      this._userPayShowChooser();
    });
    $('btnUserPayConfirm')?.addEventListener('click', () => this.submitUserPay());
    $('btnUserPayManualContinue')?.addEventListener('click', () => {
      const email = $('userPayManualEmail')?.value?.trim();
      if (!email) {
        this._userPaySetError(this.i18nText('user_pay_enter_email', 'Enter a recipient email'));
        return;
      }
      this.onUserPayPayload(email);
    });
    $('btnUserPayCopyPayload')?.addEventListener('click', () => this.copyUserPayReceiveLink());
    $('userPayImageInput')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) this.decodeUserPayImageFile(file);
    });
    this.closeUserPayModal();
  },

  _setUserPayModalVisible(visible) {
    const modal = $('userPayModal');
    const navBtn = $('btnNavOpenUserPay');
    if (!modal) return;
    if (visible) {
      modal.classList.remove('hidden');
      modal.classList.add('is-open');
      modal.removeAttribute('hidden');
      modal.setAttribute('aria-hidden', 'false');
      navBtn?.classList.add('is-active');
      navBtn?.setAttribute('aria-expanded', 'true');
    } else {
      modal.classList.add('hidden');
      modal.classList.remove('is-open');
      modal.setAttribute('hidden', '');
      modal.setAttribute('aria-hidden', 'true');
      navBtn?.classList.remove('is-active');
      navBtn?.setAttribute('aria-expanded', 'false');
    }
  },

  _resetUserPayForm() {
    $('userPayManualEmail') && ($('userPayManualEmail').value = '');
    $('userPayAmountInput') && ($('userPayAmountInput').value = '');
    $('userPayNoteInput') && ($('userPayNoteInput').value = '');
    if ($('userPayReceiveQr')) $('userPayReceiveQr').removeAttribute('src');
    if ($('userPayImageInput')) $('userPayImageInput').value = '';
    this._userPayReceivePayload = '';
    this._userPaySetError('');
    this._userPaySetUploadStatus('');
    this.setUserPayTab('scan');
    this._userPayShowStep('scan');
    this._userPayShowChooser();
  },

  openUserPayModal() {
    if (typeof AppNav !== 'undefined' && typeof AppNav.closeMobileSidebar === 'function') {
      AppNav.closeMobileSidebar();
    }
    if (!Auth.isLoggedIn()) {
      this.toast(this.i18nText('sign_in_required', 'Sign in to continue'), 'error');
      return;
    }
    if (Auth.needsPinUnlock?.()) {
      this.openPinUnlockModal();
      return;
    }
    this._userPayState = { mode: 'chooser' };
    this._userPaySetError('');
    this.setUserPayTab('scan');
    this._userPayShowStep('scan');
    this._userPayShowChooser();
    this._setUserPayModalVisible(true);
    this.loadUserPayReceiveQr().catch(() => {});
    if (this.walletUsdt == null) {
      this.loadWallet({ force: false }).catch(() => {});
    }
  },

  closeUserPayModal() {
    this.stopUserPayCamera();
    this._setUserPayModalVisible(false);
    this._resetUserPayForm();
    this._userPayState = null;
    this._userPayGuard?.end?.();
    const btn = $('btnUserPayConfirm');
    if (btn) this.setSubmitBusy(btn, false);
  },

  setUserPayTab(tab) {
    const receive = tab === 'receive';
    $('btnUserPayTabScan')?.classList.toggle('is-active', !receive);
    $('btnUserPayTabReceive')?.classList.toggle('is-active', receive);
    $('btnUserPayTabScan')?.setAttribute('aria-selected', receive ? 'false' : 'true');
    $('btnUserPayTabReceive')?.setAttribute('aria-selected', receive ? 'true' : 'false');
    const recv = $('userPayPanelReceive');
    const flow = $('userPayPanelFlow');
    recv?.classList.toggle('hidden', !receive);
    flow?.classList.toggle('hidden', receive);
    if (receive) recv?.removeAttribute('hidden');
    else recv?.setAttribute('hidden', '');
    if (receive) flow?.setAttribute('hidden', '');
    else flow?.removeAttribute('hidden');
    if (receive) this.stopUserPayCamera();
    else if (this._userPayState?.mode === 'camera') this.startUserPayCamera().catch(() => {});
  },

  async loadUserPayReceiveQr() {
    const data = await Auth.api('GET', '/api/user/usdt-wallet/pay/receive-qr', null, { sensitive: true });
    this._userPayReceivePayload = data.payload || '';
    const img = $('userPayReceiveQr');
    if (img && data.qr_image_url) {
      img.src = this.preferHttpsMediaUrl(data.qr_image_url);
      img.alt = this.i18nText('user_pay_receive_qr_alt', 'Your Pay QR code');
    }
    if ($('userPayReceiveEmail')) {
      $('userPayReceiveEmail').textContent = data.email
        ? `${this.i18nText('recipient_email', 'Recipient email')}: ${data.email}`
        : '';
    }
  },

  async copyUserPayReceiveLink() {
    const payload = this._userPayReceivePayload;
    if (!payload) {
      await this.loadUserPayReceiveQr().catch(() => {});
    }
    const link = this._userPayReceivePayload;
    if (!link) return;
    try {
      await this.copyToClipboard(link);
      this.toast(this.i18nText('user_pay_copy_ok', 'Pay link copied'), 'ok');
    } catch (_) {
      this.toast(this.i18nText('copy_failed', 'Could not copy'), 'error');
    }
  },

  _userPayShowChooser() {
    this.stopUserPayCamera();
    if (this._userPayState) this._userPayState.mode = 'chooser';
    $('userPayChooser')?.classList.remove('hidden');
    $('userPayCameraPanel')?.classList.add('hidden');
    this._userPaySetUploadStatus('');
  },

  _userPayShowCameraPanel() {
    if (this._userPayState) this._userPayState.mode = 'camera';
    $('userPayChooser')?.classList.add('hidden');
    $('userPayCameraPanel')?.classList.remove('hidden');
    this.startUserPayCamera().catch(() => {});
  },

  _userPayShowStep(step) {
    $('userPayStepScan')?.classList.toggle('hidden', step !== 'scan');
    $('userPayStepConfirm')?.classList.toggle('hidden', step !== 'confirm');
    $('userPayStepResult')?.classList.toggle('hidden', step !== 'result');
    if (step !== 'scan') this.stopUserPayCamera();
  },

  _userPaySetError(msg) {
    const el = $('userPayError');
    if (!el) return;
    const text = String(msg || '').trim();
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  },

  _userPaySetUploadStatus(msg) {
    const el = $('userPayUploadStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('hidden', !msg);
  },

  async startUserPayCamera() {
    const status = $('userPayCameraStatus');
    const video = $('userPayVideo');
    if (!video) return;
    $('userPayChooser')?.classList.add('hidden');
    $('userPayCameraPanel')?.classList.remove('hidden');
    this.stopUserPayCamera();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      video.srcObject = stream;
      await video.play();
      this._userPayState = this._userPayState || {};
      this._userPayState.stream = stream;
      this._userPayState.mode = 'camera';
      if (status) status.textContent = this.i18nText('scan_pay_camera_live', 'Point at a Pay QR code');
      this._userPayLoop();
    } catch (err) {
      if (status) status.textContent = err.message || 'Camera unavailable';
      console.warn('[user-pay] camera', err.message);
    }
  },

  stopUserPayCamera() {
    const st = this._userPayState;
    if (st?.raf) cancelAnimationFrame(st.raf);
    if (st?.stream) {
      st.stream.getTracks().forEach((t) => t.stop());
      st.stream = null;
    }
    const video = $('userPayVideo');
    if (video) video.srcObject = null;
  },

  _userPayLoop() {
    const st = this._userPayState;
    const video = $('userPayVideo');
    const canvas = $('userPayCanvas');
    if (!st || !video || !canvas || video.readyState < 2) {
      if (st) st.raf = requestAnimationFrame(() => this._userPayLoop());
      return;
    }
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w && h) {
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      this._decodeScanPayImageData(imageData).then((payload) => {
        if (payload) this.onUserPayPayload(payload);
        else if (this._userPayState === st) {
          st.raf = requestAnimationFrame(() => this._userPayLoop());
        }
      }).catch(() => {
        if (this._userPayState === st) {
          st.raf = requestAnimationFrame(() => this._userPayLoop());
        }
      });
      return;
    }
    st.raf = requestAnimationFrame(() => this._userPayLoop());
  },

  async decodeUserPayImageFile(file) {
    this._userPaySetError('');
    this._userPaySetUploadStatus('Reading QR image…');
    this.stopUserPayCamera();
    try {
      const bmp = await createImageBitmap(file);
      const candidates = [
        this._scanPayDrawScaled(bmp, 1200),
        this._scanPayDrawScaled(bmp, 800),
      ];
      let payload = null;
      for (const imageData of candidates) {
        payload = await this._decodeScanPayImageData(imageData, { tryInvert: true });
        if (payload) break;
      }
      bmp.close();
      if (!payload) {
        this._userPaySetUploadStatus('');
        this._userPaySetError(this.i18nText('user_pay_qr_not_found', 'No Pay QR found in that image.'));
        return;
      }
      this._userPaySetUploadStatus('');
      await this.onUserPayPayload(payload);
    } catch (err) {
      this._userPaySetUploadStatus('');
      this._userPaySetError(err.message || 'Could not read that image.');
    }
  },

  async onUserPayPayload(rawPayload) {
    if (!rawPayload || this._userPayState?.paying) return;
    this.stopUserPayCamera();
    this._userPaySetError('');
    try {
      const data = await Auth.api('POST', '/api/user/usdt-wallet/pay/parse', {
        payload: rawPayload,
      });
      const parsed = data.parsed || {};
      const label = parsed.recipient_label
        || parsed.to_email
        || (parsed.to_user_id ? `User #${parsed.to_user_id}` : '—');
      if (parsed.recipient_found === false) {
        throw new Error(this.i18nText('user_pay_recipient_missing', 'Recipient account not found'));
      }
      this._userPayState = {
        ...(this._userPayState || {}),
        payload: rawPayload,
        parsed,
        to_email: parsed.to_email || null,
        to_user_id: parsed.to_user_id || null,
      };
      if ($('userPayRecipientDisplay')) $('userPayRecipientDisplay').textContent = label;
      if ($('userPayAmountInput')) {
        $('userPayAmountInput').value = parsed.amount_usdt != null ? String(parsed.amount_usdt) : '';
      }
      if ($('userPayNoteInput') && parsed.note) $('userPayNoteInput').value = parsed.note;
      const avail = this.walletUsdt != null ? Number(this.walletUsdt) : null;
      if ($('userPayBalanceHint')) {
        $('userPayBalanceHint').textContent = avail != null
          ? `${this.i18nText('available_balance', 'Available balance')}: ${this.formatUsdt(avail)}`
          : '';
      }
      this.setUserPayTab('scan');
      this._userPayShowStep('confirm');
    } catch (err) {
      this._userPaySetError(err.message || 'Invalid Pay QR');
      this._userPayShowStep('scan');
    }
  },

  async submitUserPay() {
    const guard = this._userPayGuard;
    if (!guard?.tryStart()) return;

    const btn = $('btnUserPayConfirm');
    const sendingLabel = this.i18nText('user_pay_sending', 'Sending…');
    this.setSubmitBusy(btn, true, { loadingLabel: sendingLabel });
    this._userPaySetError('');

    const parsed = this._userPayState?.parsed || {};
    const amount = parseFloat($('userPayAmountInput')?.value);
    if (!Number.isFinite(amount) || amount <= 0) {
      guard.end();
      this.setSubmitBusy(btn, false);
      this._userPaySetError(this.i18nText('enter_valid_amount', 'Enter a valid amount'));
      return;
    }

    const note = $('userPayNoteInput')?.value?.trim() || parsed.note || undefined;
    const body = {
      amount_usdt: amount,
      note,
      idempotency_key: `pay-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    };
    if (parsed.to_user_id) body.to_user_id = parsed.to_user_id;
    else if (parsed.to_email || this._userPayState?.to_email) {
      body.to_email = parsed.to_email || this._userPayState.to_email;
    } else {
      guard.end();
      this.setSubmitBusy(btn, false);
      this._userPaySetError(this.i18nText('user_pay_no_recipient', 'Recipient missing'));
      return;
    }

    try {
      const data = await Auth.api('POST', '/api/user/usdt-wallet/transfer', body, { sensitive: true });
      const email = body.to_email || parsed.to_email || 'recipient';
      const msg = data.duplicate
        ? this.i18nText('user_pay_duplicate', 'Transfer already processed')
        : `${this.i18nText('user_pay_sent', 'Sent')} ${this.formatUsdt(amount)} ${this.i18nText('user_pay_to', 'to')} ${email}`;
      this.toast(msg, 'ok');
      if ($('userPayResultMessage')) $('userPayResultMessage').textContent = msg;
      if (data.wallet) {
        this.syncUsdtWalletBalancesFromPayload({
          balance_usdt: data.wallet.available_usdt ?? data.wallet.balance_usdt,
          balance_usdt_locked: data.wallet.locked_usdt ?? data.wallet.balance_usdt_locked ?? 0,
        });
      }
      this.loadWallet({ force: true }).catch(() => {});
      this._userPayShowStep('result');
      if (typeof AppNav !== 'undefined') {
        AppNav.navigate('usdt-wallet', { pushHash: false });
      }
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      const errMsg = err.message || this.i18nText('user_pay_failed', 'Payment failed');
      this._userPaySetError(errMsg);
      this.toast(errMsg, 'error');
    } finally {
      guard.end();
      this.setSubmitBusy(btn, false);
    }
  },

  openWithdrawModal() {
    $('withdrawUsdtForm')?.classList.remove('hidden');
    $('withdrawSuccessBox')?.classList.add('hidden');
    if ($('withdrawOutput')) $('withdrawOutput').textContent = '';
    if ($('withdrawWalletAddress')) $('withdrawWalletAddress').value = '';
    if ($('withdrawUsdtBankName')) $('withdrawUsdtBankName').value = '';
    if ($('withdrawUsdtAccountName')) $('withdrawUsdtAccountName').value = '';
    if ($('withdrawUsdtAccountNumber')) $('withdrawUsdtAccountNumber').value = '';
    if ($('withdrawPayoutMethod')) $('withdrawPayoutMethod').value = 'crypto';
    if ($('withdrawNetwork')) $('withdrawNetwork').value = 'TRC20';
    const balHint = $('withdrawBalanceHint');
    if (balHint) {
      balHint.textContent = this.formatWithdrawBalanceHint();
    }
    $('withdrawUsdtModal')?.classList.remove('hidden');
    this.loadWithdrawalFees({ force: true }).then(() => {
      const min = Number(this.withdrawalFees?.minimum_usdt_withdrawal ?? 10);
      if ($('withdrawAmountUsdt')) {
        $('withdrawAmountUsdt').value = min > 0 ? min.toFixed(2) : '';
      }
      this.syncWithdrawPayoutFields();
      this.updateWithdrawPreview();
    }).catch(() => {
      this.syncWithdrawPayoutFields();
      this.updateWithdrawPreview();
    });
    if (Auth.isLoggedIn() && !Auth.needsPinUnlock()) {
      this.loadUsdtWalletPage(true).catch(() => {});
    }
  },

  closeWithdrawModal() {
    $('withdrawUsdtModal')?.classList.add('hidden');
  },

  calculateWithdrawMmkPreviewClient(amountMmk) {
    const fees = this.withdrawalFees || {};
    const amount = Math.round(Number(amountMmk) || 0);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const mode = String(fees.withdrawal_service_fee_mode || fees.payment_service_fee_mode || 'fixed_plus_percent').toLowerCase();
    const feePercent = Number(fees.withdrawal_service_fee_percent ?? fees.payment_service_fee_percent ?? fees.mmk_withdraw_fee_percent ?? 4);
    const rate = Number(fees.mmk_to_usd_rate || 4500);
    const minimumFee = Math.round(Number(fees.withdrawal_service_fee_minimum_usdt ?? fees.payment_service_fee_minimum_usdt ?? 0) * rate);
    const fixedFee = Math.round(Number(fees.withdrawal_service_fee_fixed_usdt ?? fees.payment_service_fee_fixed_usdt ?? 0) * rate);
    const percentFee = Math.round(amount * feePercent / 100);
    let feeMmk = 0;
    if (mode === 'off') feeMmk = 0;
    else if (mode === 'percent') feeMmk = percentFee;
    else if (mode === 'fixed') feeMmk = minimumFee;
    else if (mode === 'fixed_plus_percent') feeMmk = Math.max(fixedFee + percentFee, minimumFee);
    else feeMmk = Math.max(percentFee, minimumFee);
    const netMmk = amount - feeMmk;
    const min = Number(fees.minimum_mmk_withdrawal || 10000);
    const usedMinimum = mode === 'max_percent_or_min' && percentFee < minimumFee;
    let feeLabel = 'No service fee';
    if (feeMmk > 0) {
      if (mode === 'fixed_plus_percent') {
        feeLabel = fixedFee > 0
          ? `fixed ${fixedFee.toLocaleString()} MMK + ${feePercent}% (${feeMmk.toLocaleString()} MMK)`
          : `${feePercent}% (${feeMmk.toLocaleString()} MMK)`;
      } else if (mode === 'fixed') feeLabel = `fixed ${feeMmk.toLocaleString()} MMK`;
      else if (mode === 'percent') feeLabel = `${feePercent}% (${feeMmk.toLocaleString()} MMK)`;
      else if (usedMinimum) {
        feeLabel = `min ${minimumFee.toLocaleString()} MMK (${feePercent}% = ${percentFee.toLocaleString()} MMK)`;
      } else feeLabel = `${feePercent}% (${feeMmk.toLocaleString()} MMK)`;
    }
    return {
      amount_mmk: amount,
      fee_mmk: feeMmk,
      net_mmk: netMmk,
      fee_percent: feePercent,
      fee_mode: mode,
      fee_label: feeLabel,
      minimum_mmk_withdrawal: min,
      below_minimum: amount < min,
      invalid_net: netMmk <= 0,
    };
  },

  updateWithdrawMmkPreview() {
    const amount = parseFloat($('withdrawAmountMmk')?.value);
    const preview = this.calculateWithdrawMmkPreviewClient(amount);
    if (!preview) {
      if ($('withdrawMmkPreviewFee')) $('withdrawMmkPreviewFee').textContent = '—';
      if ($('withdrawMmkPreviewNet')) $('withdrawMmkPreviewNet').textContent = '—';
      if ($('withdrawMmkPreviewSummary')) $('withdrawMmkPreviewSummary').textContent = 'Enter an amount to preview.';
      return;
    }
    if ($('withdrawMmkPreviewFee')) $('withdrawMmkPreviewFee').textContent = preview.fee_label;
    if ($('withdrawMmkPreviewNet')) $('withdrawMmkPreviewNet').textContent = `${preview.net_mmk.toLocaleString()} MMK`;
    let summary = `Requested ${preview.amount_mmk.toLocaleString()} MMK − fee = ${preview.net_mmk.toLocaleString()} MMK to your bank.`;
    if (preview.below_minimum) summary = `Minimum withdrawal is ${Math.round(preview.minimum_mmk_withdrawal).toLocaleString()} MMK.`;
    if (preview.invalid_net) summary = 'Amount too small after fee.';
    if ($('withdrawMmkPreviewSummary')) $('withdrawMmkPreviewSummary').textContent = summary;
  },

  openWithdrawMmkModal() {
    $('withdrawMmkForm')?.classList.remove('hidden');
    $('withdrawMmkSuccessBox')?.classList.add('hidden');
    if ($('withdrawMmkBankName')) $('withdrawMmkBankName').value = '';
    if ($('withdrawMmkAccountName')) $('withdrawMmkAccountName').value = '';
    if ($('withdrawMmkAccountNumber')) $('withdrawMmkAccountNumber').value = '';
    if ($('withdrawAmountMmk')) {
      const min = Number(this.withdrawalFees?.minimum_mmk_withdrawal || 10000);
      $('withdrawAmountMmk').value = String(Math.round(min));
    }
    const balHint = $('withdrawMmkBalanceHint');
    if (balHint) {
      balHint.textContent = `Available: ${Math.round(Number(this.walletMmk ?? 0)).toLocaleString()} MMK`;
    }
    $('withdrawMmkModal')?.classList.remove('hidden');
    this.updateWithdrawMmkPreview();
  },

  closeWithdrawMmkModal() {
    $('withdrawMmkModal')?.classList.add('hidden');
  },

  bindWithdrawUsdt() {
    $('withdrawUsdtModalClose')?.addEventListener('click', () => this.closeWithdrawModal());
    $('withdrawUsdtModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'withdrawUsdtModal') this.closeWithdrawModal();
    });
    $('btnOpenScanPay')?.addEventListener('click', () => this.openScanPayModal());
    $('btnOpenWithdrawUsdt')?.addEventListener('click', () => {
      if (!Auth.isLoggedIn()) {
        this.toast('Sign in to withdraw USDT', 'error');
        return;
      }
      this.openWithdrawModal();
    });

    $('withdrawPayoutMethod')?.addEventListener('change', () => this.syncWithdrawPayoutFields());
    $('withdrawNetwork')?.addEventListener('change', () => this.updateWithdrawPreview());
    $('withdrawAmountUsdt')?.addEventListener('input', () => this.updateWithdrawPreview());

    $('withdrawUsdtForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const method = this.getWithdrawPayoutMethod();
      const cryptoLike = this.isWithdrawCryptoLikeMethod(method);
      const network = $('withdrawNetwork')?.value || 'TRC20';
      const walletAddress = $('withdrawWalletAddress')?.value?.trim();
      const amount = parseFloat($('withdrawAmountUsdt')?.value);
      const preview = this.calculateWithdrawPreviewClient(amount);

      if (!preview || preview.below_minimum || preview.invalid_net) {
        this.toast('Enter a valid withdrawal amount', 'error');
        return;
      }

      if (cryptoLike && !walletAddress) {
        this.toast('Enter a valid crypto wallet address', 'error');
        return;
      }

      const bankName = $('withdrawUsdtBankName')?.value?.trim();
      const accountName = $('withdrawUsdtAccountName')?.value?.trim();
      const accountNumber = $('withdrawUsdtAccountNumber')?.value?.trim();
      if (method === 'bank' && (!bankName || !accountName || !accountNumber)) {
        this.toast('Enter bank name, account name, and account number', 'error');
        return;
      }

      if (Number(this.walletUsdt ?? 0) < preview.amount_usdt) {
        this.toast(`Insufficient USDT balance. Need $${preview.amount_usdt.toFixed(2)} USDT.`, 'error');
        return;
      }

      const btn = $('btnSubmitWithdrawUsdt');
      const prevLabel = btn?.textContent;
      if (btn) {
        btn.disabled = true;
        btn.textContent = method === 'crypto' && network === 'TRC20' ? 'Sending via master wallet…' : 'Submitting…';
      }

      try {
        const payload = method === 'bank'
          ? {
            payout_method: 'bank',
            amount_usdt: preview.amount_usdt,
            bank_name: bankName,
            account_name: accountName,
            account_number: accountNumber,
          }
          : {
            payout_method: 'crypto',
            network,
            wallet_address: walletAddress,
            amount_usdt: preview.amount_usdt,
          };

        const data = await (window.EisyServices?.withdrawal?.createUsdt
          ? window.EisyServices.withdrawal.createUsdt(payload)
          : Auth.api('POST', '/api/withdrawal/usdt', payload, { sensitive: true }));

        if (data.success === false) {
          throw Object.assign(new Error(data.error || data.message || 'Withdrawal failed'), {
            code: data.code || 'WITHDRAWAL_FAILED',
          });
        }

        if (data.wallet) {
          this.walletUsdt = data.wallet.balance_usdt;
          this.walletMmk = data.wallet.balance_mmk ?? this.walletMmk;
          if ($('sumBalanceUsdt')) $('sumBalanceUsdt').textContent = data.wallet.usdt_formatted || `$ ${Number(data.wallet.balance_usdt).toFixed(2)} USDT`;
          if ($('sumBalanceMmk') && data.wallet.mmk_formatted) $('sumBalanceMmk').textContent = data.wallet.mmk_formatted;
        }

        $('withdrawUsdtForm')?.classList.add('hidden');
        $('withdrawSuccessBox')?.classList.remove('hidden');
        if ($('withdrawRefCode')) $('withdrawRefCode').textContent = data.ref_code || data.withdrawal?.ref_code || '—';
        if ($('withdrawSuccessMessage')) {
          const txHint = data.payout?.tx_hash || data.withdrawal?.tx_hash;
          $('withdrawSuccessMessage').textContent = data.message
            || (method === 'bank'
              ? `Withdrawal submitted. ${Math.round(preview.amount_mmk || 0).toLocaleString()} MMK will be sent to your bank after processing.`
              : network === 'TRC20'
                ? `Withdrawal completed. Net $${Number(data.withdrawal?.net_usdt || preview.net_usdt).toFixed(2)} USDT sent via master wallet${txHint ? ` (tx ${txHint})` : ''}.`
                : `Withdrawal submitted. Net $${Number(data.withdrawal?.net_usdt || preview.net_usdt).toFixed(2)} USDT will be sent after processing.`);
        }
        this.toast(
          method === 'crypto' && network === 'TRC20' && data.payout_submitted
            ? 'USDT sent via master wallet'
            : 'Withdrawal request submitted',
          'ok'
        );
        this.log(
          method === 'bank'
            ? `Withdrawal ${data.ref_code}: ${Math.round(preview.amount_mmk || 0).toLocaleString()} MMK to bank`
            : network === 'TRC20'
              ? `TRC20 master-wallet withdrawal ${data.ref_code}: $${preview.net_usdt.toFixed(2)} net`
              : `Withdrawal ${data.ref_code}: $${preview.net_usdt.toFixed(2)} net (${network})`,
          'ok'
        );
        this._usdtWalletCache = null;
        this.loadUsdtWalletPage(true);
      } catch (err) {
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
        this.toast(err.message || 'Withdrawal failed', 'error');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevLabel || window.EisyI18n?.t?.('btn_submit_withdraw') || 'Withdraw USDT';
          btn.dataset.i18n = 'btn_submit_withdraw';
        }
      }
    });
  },

  bindWithdrawMmk() {
    $('withdrawMmkModalClose')?.addEventListener('click', () => this.closeWithdrawMmkModal());
    $('withdrawMmkModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'withdrawMmkModal') this.closeWithdrawMmkModal();
    });
    $('btnOpenWithdrawMmk')?.addEventListener('click', () => {
      if (!Auth.isLoggedIn()) {
        this.toast('Sign in to withdraw MMK', 'error');
        return;
      }
      this.openWithdrawMmkModal();
    });
    $('withdrawAmountMmk')?.addEventListener('input', () => this.updateWithdrawMmkPreview());

    $('withdrawMmkForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const bankName = $('withdrawMmkBankName')?.value?.trim();
      const accountName = $('withdrawMmkAccountName')?.value?.trim();
      const accountNumber = $('withdrawMmkAccountNumber')?.value?.trim();
      const amount = Math.round(parseFloat($('withdrawAmountMmk')?.value) || 0);
      const preview = this.calculateWithdrawMmkPreviewClient(amount);

      if (!bankName || !accountName || !accountNumber) {
        this.toast('Enter bank name, account name, and account number', 'error');
        return;
      }
      if (!preview || preview.below_minimum || preview.invalid_net) {
        this.toast('Enter a valid MMK withdrawal amount', 'error');
        return;
      }
      if (Number(this.walletMmk ?? 0) < preview.amount_mmk) {
        this.toast(`Insufficient MMK balance. Need ${preview.amount_mmk.toLocaleString()} MMK.`, 'error');
        return;
      }

      const btn = $('btnSubmitWithdrawMmk');
      const prevLabel = btn?.textContent;
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Submitting…';
      }

      try {
        const data = await Auth.api('POST', '/api/withdrawal/mmk', {
          amount_mmk: preview.amount_mmk,
          bank_name: bankName,
          account_name: accountName,
          account_number: accountNumber,
        }, { sensitive: true });

        if (data.wallet) {
          this.walletMmk = data.wallet.balance_mmk;
          if ($('sumBalanceMmk')) {
            $('sumBalanceMmk').textContent = data.wallet.mmk_formatted
              || `Ks ${Math.round(Number(data.wallet.balance_mmk)).toLocaleString()} MMK`;
          }
        }

        $('withdrawMmkForm')?.classList.add('hidden');
        $('withdrawMmkSuccessBox')?.classList.remove('hidden');
        if ($('withdrawMmkRefCode')) $('withdrawMmkRefCode').textContent = data.ref_code || '—';
        if ($('withdrawMmkSuccessMessage')) {
          $('withdrawMmkSuccessMessage').textContent = data.message
            || `Withdrawal submitted. ${preview.net_mmk.toLocaleString()} MMK will be sent to your bank after processing.`;
        }
        this.toast('MMK withdrawal submitted', 'ok');
        this.log(`MMK withdrawal ${data.ref_code}: ${preview.net_mmk.toLocaleString()} MMK to ${bankName}`, 'ok');
      } catch (err) {
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
        this.toast(err.message || 'MMK withdrawal failed', 'error');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevLabel || 'Submit Withdrawal Request';
        }
      }
    });
  },

  bindReloadCard() {
    $('reloadCardModalClose')?.addEventListener('click', () => this.closeReloadModal());
    $('reloadCardModal')?.addEventListener('click', (e) => {
      if (e.target.id === 'reloadCardModal') this.closeReloadModal();
    });

    document.querySelectorAll('[data-open-reload], #btnOpenReloadModal').forEach((btn) => {
      btn.addEventListener('click', () => this.openReloadModal());
    });

    $('btnReloadSelectedCard')?.addEventListener('click', () => {
      const card = this.allCards[this.activeCardIndex];
      if (!card || !this.isCardActive(card)) {
        this.toast('Select an active card to reload', 'error');
        return;
      }
      this.openReloadModal(card.id);
    });

    $('reloadCardSelect')?.addEventListener('change', () => this.updateReloadPreview());
    $('reloadAmountUsdt')?.addEventListener('input', () => this.updateReloadPreview());

    $('reloadCardForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const cardId = parseInt($('reloadCardSelect').value, 10);
      const preview = this.calculateReloadPreviewUsdtClient(parseFloat($('reloadAmountUsdt')?.value));

      if (!cardId || !preview || preview.below_min) {
        this.toast('Please select a card and enter a valid top-up amount', 'error');
        return;
      }

      if (Number(this.walletUsdt ?? 0) < preview.deposit_usdt) {
        this.toast(`Insufficient USDT wallet. Need ${this.formatUsdt(preview.deposit_usdt)}. Top up first.`, 'error');
        this.closeReloadModal();
        this.openUsdtTopUpModal();
        return;
      }

      try {
        const data = await Auth.api('POST', `/api/user/cards/${cardId}/topup`, {
          amount_usdt: preview.top_up_usd,
        }, { sensitive: true });

        const msg = data.message || 'Card topped up.';
        this.toast(msg, 'ok');
        this.log(msg, 'ok');
        this.closeReloadModalAndReset();
        this.loadWallet();
        this.loadAllCards({ forceRefresh: true, preserveSelection: true, silent: true });
        this.loadReloadHistory();
        this.loadDepositHistory();
        this.loadTransactions();
      } catch (err) {
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
        if (err.code === 'INSUFFICIENT_USDT_BALANCE') {
          this.toast(err.message, 'error');
          this.openUsdtTopUpModal();
          return;
        }
        this.toast(err.message || 'Reload request failed', 'error');
        this.log(err.message, 'error');
      }
    });
  },

  previewReloadScreenshot() {
    const file = $('reloadScreenshot').files?.[0];
    if (!file) { this.clearReloadScreenshotPreview(); return; }

    const isImage = file.type.startsWith('image/');
    const isVideo = file.type.startsWith('video/');
    if (!isImage && !isVideo) {
      this.toast('Please select an image or video file', 'error');
      $('reloadScreenshot').value = '';
      return;
    }

    this.clearReloadScreenshotPreview(false);
    this._reloadReceiptFile = file;

    this.readReceiptFileAsDataUrl(file, {
      onLoad: (dataUrl) => {
        this._reloadReceiptBase64 = dataUrl;
        this._reloadReceiptUrl = dataUrl;
        this._reloadProofUrl = dataUrl;
        const img = $('reloadScreenshotImg');
        const video = $('reloadProofVideo');
        if (isVideo) {
          if (video) {
            video.src = dataUrl;
            video.classList.remove('hidden');
          }
          img?.classList.add('hidden');
        } else {
          if (img) {
            img.src = dataUrl;
            img.classList.remove('hidden');
          }
          video?.classList.add('hidden');
        }
        $('reloadScreenshotPreview')?.classList.remove('hidden');
      },
    });
  },

  clearReloadScreenshotPreview(revoke = true) {
    if (revoke && this._reloadProofUrl && String(this._reloadProofUrl).startsWith('blob:')) {
      URL.revokeObjectURL(this._reloadProofUrl);
    }
    this._reloadProofUrl = null;
    this._reloadReceiptBase64 = null;
    this._reloadReceiptUrl = null;
    this._reloadReceiptFile = null;
    if ($('reloadScreenshot')) $('reloadScreenshot').value = '';
    const img = $('reloadScreenshotImg');
    if (img) {
      if (img.src?.startsWith('blob:')) URL.revokeObjectURL(img.src);
      img.src = '';
      img.classList.add('hidden');
    }
    const video = $('reloadProofVideo');
    if (video) {
      video.pause();
      if (video.src?.startsWith('blob:')) URL.revokeObjectURL(video.src);
      video.removeAttribute('src');
      video.load();
      video.classList.add('hidden');
    }
    $('reloadScreenshotPreview')?.classList.add('hidden');
  },

  startReloadPolling(ref) {
    if (this.reloadPollTimer) clearInterval(this.reloadPollTimer);
    this.reloadPollTimer = setInterval(async () => {
      if (window.EisyScroll?.isScrolling?.()) return;
      try {
        const { deposit } = await Auth.api('GET', `/api/deposit/status/${ref}`);
        if (deposit.status === 'VERIFIED') {
          clearInterval(this.reloadPollTimer);
          $('reloadStatus').textContent = 'Reload approved — card balance updated!';
          $('reloadStatus').className = 'status-line ok';
          this.loadAllCards({ preserveSelection: true, silent: true });
          this.loadDepositHistory();
        }
      } catch (_) {}
    }, 3000);
  },

  updateHomeRateSummary() {
    const p = this.cardPricing;
    const el = $('homeRateSummary');
    if (!el) return;
    if (!p) {
      el.textContent = 'Loading rate…';
      return;
    }
    const eff = p.rate_effective_date ? ` (Effective: ${p.rate_effective_date})` : '';
    const cardFee = Number(p.card_issuance_fee_usd || 0).toFixed(2);
    const minDep = Number(p.minimum_initial_deposit_usd || 0).toFixed(2);
    el.textContent = `Card issue: 1 USDT ≈ 1 USD · Fee $${cardFee} · Min $${minDep} · Reload: USDT wallet only${eff}`;
  },

  formatRatesFeeLabel({ mode, fixed, percent, minimum } = {}) {
    const modeName = String(mode || 'fixed_plus_percent').toLowerCase();
    const pct = Number(percent);
    const minFee = Number(minimum);
    const fixedFee = Number(fixed);
    const safePct = Number.isFinite(pct) ? pct : 0;
    const safeMin = Number.isFinite(minFee) ? minFee : 0;
    const safeFixed = Number.isFinite(fixedFee) ? fixedFee : 0;
    const money = (n) => `$${n.toFixed(2)}`;
    const pctLabel = String(Math.round(safePct * 100) / 100);
    if (modeName === 'off') return 'No service fee';
    if (modeName === 'fixed') return `fixed ${money(safeMin)}`;
    if (modeName === 'percent') {
      return safeMin > 0 ? `${pctLabel}% (min ${money(safeMin)})` : `${pctLabel}%`;
    }
    if (safeFixed > 0 && safePct > 0) {
      const base = `${money(safeFixed)} + ${pctLabel}%`;
      return safeMin > 0 ? `${base} (min ${money(safeMin)})` : base;
    }
    if (safeFixed > 0) {
      return safeMin > safeFixed ? `${money(safeFixed)} (min ${money(safeMin)})` : `${money(safeFixed)} fixed`;
    }
    if (safePct > 0) {
      return safeMin > 0 ? `${pctLabel}% (min ${money(safeMin)})` : `${pctLabel}%`;
    }
    if (safeMin > 0) return `min ${money(safeMin)}`;
    return money(0);
  },

  renderRatesPage() {
    const p = this.cardPricing;
    const wf = (p && p.withdrawal_fees) || this.withdrawalFees || null;
    if (!p && !wf) return;

    const setText = (id, text) => {
      const el = $(id);
      if (el && text != null && text !== '') el.textContent = text;
    };

    if (p && p.mmk_to_usd_rate != null) {
      const rate = Number(p.mmk_to_usd_rate);
      const fee = Number(p.card_issuance_fee_usd);
      const min = Number(p.minimum_initial_deposit_usd);
      const eff = p.rate_effective_date || '';
      if (Number.isFinite(rate) && rate > 0) {
        setText('ratesExchangeValue', `1 USD = ${rate.toLocaleString()} MMK`);
      }
      setText('ratesEffectiveDate', eff ? `Effective: ${eff}` : '');
      if (Number.isFinite(fee)) setText('ratesCardFee', `$${fee.toFixed(2)}`);
      if (Number.isFinite(min)) setText('ratesMinDeposit', `$${min.toFixed(2)}`);
      if (
        p.card_reload_fee_usd != null
        || p.card_reload_fee_percent != null
        || p.card_reload_fee_minimum_usd != null
      ) {
        setText('ratesReloadFee', this.formatRatesFeeLabel({
          mode: 'fixed_plus_percent',
          fixed: p.card_reload_fee_usd,
          percent: p.card_reload_fee_percent,
          minimum: p.card_reload_fee_minimum_usd,
        }));
      }

      const fundingPercent = Number(p.card_funding_fee_percent) || 0;
      const fundingFee = Math.round((min * fundingPercent / 100) * 100) / 100;
      const processingFee = Number(p.card_processing_fee_usd);
      const processingFeeUsd = Number.isFinite(processingFee) && processingFee >= 0 ? processingFee : 1.5;
      const totalUsd = Math.round((min + fee + fundingFee + processingFeeUsd) * 100) / 100;
      const totalMmk = Math.ceil(totalUsd * rate);
      const sample = $('ratesSampleBreakdown');
      if (sample && Number.isFinite(rate) && Number.isFinite(fee) && Number.isFinite(min)) {
        sample.innerHTML = `
          <div class="pricing-row"><span>Initial Card Load (min)</span><strong>$${min.toFixed(2)}</strong></div>
          <div class="pricing-row"><span>+ Card Issuance Fee</span><strong>$${fee.toFixed(2)}</strong></div>
          <div class="pricing-row"><span>+ Funding Fee</span><strong>$${fundingFee.toFixed(2)}</strong></div>
          <div class="pricing-row"><span>+ Processing Fee</span><strong>$${processingFeeUsd.toFixed(2)}</strong></div>
          <div class="pricing-row pricing-total"><span>= Total USD Required</span><strong>$${totalUsd.toFixed(2)}</strong></div>
          <div class="pricing-row pricing-mmk"><span>Total Payable (MMK)</span><strong>${totalMmk.toLocaleString()} MMK</strong></div>
          <p class="hint pricing-rate">At today's rate: 1 USD = ${rate.toLocaleString()} MMK</p>
        `;
      }
    }

    if (wf && (
      wf.withdrawal_service_fee_percent != null
      || wf.withdrawal_service_fee_fixed_usdt != null
      || wf.minimum_usdt_withdrawal != null
      || wf.payment_service_fee_percent != null
    )) {
      const unifiedLabel = this.formatRatesFeeLabel({
        mode: wf.withdrawal_service_fee_mode || wf.payment_service_fee_mode || 'fixed_plus_percent',
        fixed: wf.withdrawal_service_fee_fixed_usdt ?? wf.payment_service_fee_fixed_usdt ?? 0,
        percent: wf.withdrawal_service_fee_percent ?? wf.payment_service_fee_percent ?? 0,
        minimum: wf.withdrawal_service_fee_minimum_usdt ?? wf.payment_service_fee_minimum_usdt ?? 0,
      });
      setText('ratesWithdrawFeeTrc20', unifiedLabel);
      const minWd = Number(wf.minimum_usdt_withdrawal);
      if (Number.isFinite(minWd)) setText('ratesMinWithdrawal', `$${minWd.toFixed(2)}`);
    }
  },

  userStatusBadge(status) {
    const s = String(status || '').toUpperCase();
    const labels = {
      VERIFIED: typeof t === 'function' ? t('verified') : 'Approved',
      APPROVED: typeof t === 'function' ? t('verified') : 'Approved',
      ACTIVE: typeof t === 'function' ? t('verified') : 'Approved',
      SUBMITTED: typeof t === 'function' ? t('pending_approval') : 'Pending Approval',
      UNDER_REVIEW: typeof t === 'function' ? t('pending_approval') : 'Pending Approval',
      PENDING: typeof t === 'function' ? t('pending_approval') : 'Pending Approval',
      REJECTED: typeof t === 'function' ? t('rejected') : 'Rejected',
      FAILED: typeof t === 'function' ? t('rejected') : 'Rejected',
    };
    const cls = {
      VERIFIED: 'ok', ACTIVE: 'ok', APPROVED: 'ok',
      SUBMITTED: 'warn', UNDER_REVIEW: 'warn', PENDING: 'warn',
      REJECTED: 'err', FAILED: 'err',
    }[s] || 'muted';
    const label = labels[s] || status || 'Unknown';
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return `<span class="badge badge-${cls}">${esc(label)}</span>`;
  },

  reloadStatusBadge(status) {
    const s = String(status || '').toLowerCase();
    const labels = {
      pending: 'PENDING',
      approved: 'COMPLETED',
      completed: 'COMPLETED',
      rejected: 'REJECTED',
      cancelled: 'REJECTED',
    };
    const cls = {
      pending: 'warn',
      approved: 'ok',
      completed: 'ok',
      rejected: 'err',
      cancelled: 'err',
    }[s] || 'muted';
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return `<span class="badge badge-${cls}">${esc(labels[s] || String(status || 'UNKNOWN').toUpperCase())}</span>`;
  },

  isPendingReloadStatus(status) {
    return String(status || '').toLowerCase() === 'pending';
  },

  renderReloadHistoryRow(r) {
    const pending = this.isPendingReloadStatus(r.status);
    const usd = r.net_usd_to_card != null ? `$${Number(r.net_usd_to_card).toFixed(2)}` : '—';
    const mmk = r.amount_mmk != null ? `${Number(r.amount_mmk).toLocaleString()} MMK` : null;
    const usdt = r.wallet_type === 'usdt' && r.amount_usdt != null
      ? `$${Number(r.amount_usdt).toFixed(2)} USDT`
      : null;
    const amountParts = [usd !== '—' ? `${usd} USD` : null, mmk, usdt].filter(Boolean);
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return `
      <tr class="${pending ? 'deposit-history-row-pending' : ''}">
        <td><small>${esc(this.formatDepositDate(r.created_at))}</small></td>
        <td class="deposit-amount-cell"><strong>${esc(amountParts.join(' · ') || '—')}</strong></td>
        <td>${this.reloadStatusBadge(r.status)}</td>
      </tr>`;
  },

  renderReloadHistoryTable(reloads) {
    if (!reloads?.length) {
      return '<p class="hint">No card reload requests yet.</p>';
    }
    return `
      <table class="data-table">
        <thead><tr>
          <th>Date &amp; Time</th><th>Reload Amount</th><th>Status</th>
        </tr></thead>
        <tbody>${reloads.map((r) => this.renderReloadHistoryRow(r)).join('')}</tbody>
      </table>`;
  },

  async loadReloadHistory(preloadedReloads = null, opts = {}) {
    if (!Auth.isLoggedIn()) return;
    const targets = [$('cardsReloadHistoryTable')].filter(Boolean);
    if (!targets.length) return;
    const force = Boolean(opts.force) || (preloadedReloads != null && typeof preloadedReloads === 'object' && !Array.isArray(preloadedReloads) && preloadedReloads.force);
    // Support both loadReloadHistory(rows) and loadReloadHistory({ force: true })
    if (preloadedReloads && !Array.isArray(preloadedReloads) && typeof preloadedReloads === 'object') {
      opts = preloadedReloads;
      preloadedReloads = null;
    }
    const doForce = Boolean(opts.force);
    if (!doForce && preloadedReloads == null && this._isFresh('reloads')) return;

    const run = async () => {
      try {
        let reloads = Array.isArray(preloadedReloads) ? preloadedReloads : null;
        if (!reloads) {
          if (window.SupabaseBridge?.isReady() && Auth.user?.id) {
            reloads = await window.SupabaseBridge.fetchUserReloads(Auth.user.id);
          }
          if (reloads == null) {
            const data = await Auth.api('GET', '/api/user/reloads');
            reloads = data.reloads || [];
          }
        }
        this._markFetched('reloads');
        const html = this.renderReloadHistoryTable(reloads);
        targets.forEach((el) => { el.innerHTML = html; });
      } catch (err) {
        const msg = `<p class="hint">${err.message || 'Failed to load reload history'}</p>`;
        targets.forEach((el) => { el.innerHTML = msg; });
      }
    };

    if (Array.isArray(preloadedReloads)) return run();
    return this._withInflight('reloads', run, { force: doForce });
  },

  renderDepositHistoryRow(d) {
    const isP2p = d.is_p2p || d.deposit_channel === 'p2p' || d.metadata?.deposit_channel === 'p2p';
    const purpose = isP2p && d.purpose === 'usdt_topup'
      ? { text: 'P2P USDT Deposit', cls: 'usdt' }
      : this.depositPurposeMeta(d.purpose);
    const pending = this.isPendingDepositStatus(d.status)
      || (isP2p && d.p2p_status === 'pending_verification');
    const txn = d.kpay_transaction_id || d.txn_id;
    const ref = d.ref_code || '—';
    const isUsdt = d.purpose === 'usdt_topup';
    const amountPrimary = isUsdt
      ? (d.amount_usd != null ? `$${Number(d.amount_usd).toFixed(2)} USDT` : '—')
      : (d.amount_mmk != null ? `${Number(d.amount_mmk).toLocaleString()} MMK` : '—');
    const amountSecondary = !isUsdt && d.amount_usd != null ? `$${Number(d.amount_usd).toFixed(2)} USD` : '';
    const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return `
      <tr class="${pending ? 'deposit-history-row-pending' : ''}">
        <td><small>${esc(this.formatDepositDate(d.submitted_at || d.created_at))}</small></td>
        <td><span class="deposit-purpose-badge ${purpose.cls}">${esc(purpose.text)}</span></td>
        <td class="deposit-amount-cell"><strong>${esc(amountPrimary)}</strong>${amountSecondary ? `<small>${esc(amountSecondary)}</small>` : ''}</td>
        <td class="deposit-ref-cell">
          <code>${esc(ref)}</code>
          ${txn ? `<div class="deposit-txn-cell">Txn: ${esc(txn)}</div>` : ''}
        </td>
        <td>${this.depositStatusBadge(d)}</td>
      </tr>`;
  },

  depositStatusBadge(d) {
    const isP2p = d.is_p2p || d.deposit_channel === 'p2p';
    if (isP2p && d.p2p_status === 'pending_verification') {
      return '<span class="badge badge-warn">Pending P2P Verification</span>';
    }
    if (isP2p && d.status === 'UNDER_REVIEW') {
      return '<span class="badge badge-warn">Pending P2P Verification</span>';
    }
    return this.userStatusBadge(d.status);
  },

  renderPendingRequestsList(deposits, reloads) {
    const el = $('pendingRequestsList');
    if (!el) return;
    const pendingDeposits = (deposits || []).filter((d) => this.isPendingDepositStatus(d.status));
    const pendingReloads = (reloads || []).filter((r) => this.isPendingReloadStatus(r.status));
    const depositRows = pendingDeposits.map((d) => this.renderDepositHistoryRow(d));
    const reloadRows = pendingReloads.map((r) => {
      const pending = true;
      const amount = r.wallet_type === 'usdt'
        ? (r.amount_usdt != null ? `$${Number(r.amount_usdt).toFixed(2)} USDT` : '—')
        : (r.amount_mmk != null ? `${Number(r.amount_mmk).toLocaleString()} MMK` : '—');
      const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      return `
        <tr class="${pending ? 'deposit-history-row-pending' : ''}">
          <td><small>${esc(this.formatDepositDate(r.created_at))}</small></td>
          <td><span class="deposit-purpose-badge reload">Card Reload</span></td>
          <td class="deposit-amount-cell"><strong>${esc(amount)}</strong><small>$${Number(r.net_usd_to_card || 0).toFixed(2)} USD</small></td>
          <td class="deposit-ref-cell"><code>Reload #${esc(r.id)}</code><div class="deposit-txn-cell">${esc(r.card_label || '')}</div></td>
          <td>${this.reloadStatusBadge(r.status)}</td>
        </tr>`;
    });
    const rows = [...depositRows, ...reloadRows];
    if (!rows.length) {
      el.innerHTML = '<p class="hint pending-requests-empty">No active pending requests — you\'re all caught up.</p>';
      return;
    }
    el.innerHTML = `
      <table class="data-table">
        <thead><tr>
          <th>Date &amp; Time</th><th>Request Type</th><th>Amount</th><th>Ref / Txn</th><th>Status</th>
        </tr></thead>
        <tbody>${rows.join('')}</tbody>
      </table>`;
  },

  async loadDepositHistory(opts = {}) {
    if (!Auth.isLoggedIn()) return;
    const force = Boolean(opts.force);
    if (!force && this._isFresh('deposits')) return;

    const el = $('depositHistoryTable');
    if (!el) return;

    return this._withInflight('deposits', async () => {
      if (!el.querySelector('table') && !el.querySelector('.hint')) {
        el.innerHTML = '<p class="hint">Loading…</p>';
      }
      try {
        let deposits = [];
        let reloads = [];

        if (window.SupabaseBridge?.isReady() && Auth.user?.id) {
          [deposits, reloads] = await Promise.all([
            window.SupabaseBridge.fetchUserDeposits(Auth.user.id),
            window.SupabaseBridge.fetchUserReloads(Auth.user.id),
          ]);
        } else {
          const [{ deposits: apiDeposits }, { reloads: apiReloads }] = await Promise.all([
            Auth.api('GET', '/api/user/deposits'),
            Auth.api('GET', '/api/user/reloads'),
          ]);
          deposits = apiDeposits || [];
          reloads = apiReloads || [];
        }

        this._markFetched('deposits');
        this.renderPendingRequestsList(deposits, reloads);
        await this.loadReloadHistory(reloads);
        if (!deposits.length) {
          el.innerHTML = '<p class="hint">No deposit requests yet.</p>';
          return;
        }
        el.innerHTML = `
          <table class="data-table">
            <thead><tr>
              <th>Date &amp; Time</th>
              <th>Request Type</th>
              <th>Amount (MMK / USD)</th>
              <th>Ref / Txn ID</th>
              <th>Status</th>
            </tr></thead>
            <tbody>${deposits.map((d) => this.renderDepositHistoryRow(d)).join('')}</tbody>
          </table>`;
      } catch (err) {
        el.innerHTML = `<p class="hint">${err.message || 'Failed to load deposits'}</p>`;
        this.renderPendingRequestsList([], []);
      }
    });
  },

  async loadTransactions() {
    if (!Auth.isLoggedIn()) return;
    const el = $('txHistory');
    // Dashboard no longer mounts #txHistory — avoid a wasted round-trip on every bootstrap.
    if (!el) return;
    if (this._isFresh('transactions')) return;
    return this._withInflight('transactions', async () => {
      try {
        const { transactions } = await Auth.api('GET', '/api/user/transactions');
        if (!el.isConnected) return;
        this._markFetched('transactions');
        el.innerHTML = transactions.length ? `
        <table class="data-table">
          <thead><tr><th>Time</th><th>Type</th><th>USD</th><th>Description</th></tr></thead>
          <tbody>${transactions.map((t) => `
            <tr>
              <td><small>${t.created_at}</small></td>
              <td><code>${t.type}</code></td>
              <td>${t.amount_usd != null ? '$' + Number(t.amount_usd).toFixed(2) : '—'}</td>
              <td><small>${t.description || ''}</small></td>
            </tr>
          `).join('')}</tbody>
        </table>` : '<p class="hint">No transactions yet.</p>';
      } catch (err) {
        console.warn('[tx history]', err.message);
      }
    });
  },

  async loadSupportThreads() {
    if (!Auth.isLoggedIn()) return;
    try {
      const { threads } = await Auth.api('GET', '/api/support/threads');
      const el = $('supportThreadsUser');
      if (!el) return;
      el.innerHTML = threads.length
        ? threads.map((t) => `<div class="thread-item"><strong>${t.subject}</strong><small>${t.status} · ${t.updated_at}</small></div>`).join('')
        : '<p class="hint">No support tickets yet.</p>';
    } catch (_) {}
  },

  async _fetchWalletPayload(opts = {}) {
    // Prefer ?fast=1 for soft loads. force/full runs HD deposit scan with a longer client budget.
    const useFast = opts.full === true
      ? false
      : (opts.fast === true || (opts.fast == null && !opts.force));
    const timeoutMs = Number.isFinite(opts.timeoutMs)
      ? opts.timeoutMs
      : (useFast ? 20000 : 45000);
    const maxAttempts = Math.max(1, Math.min(4, Number(opts.retries) || 3));
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await Auth.api(
          'GET',
          '/api/user/wallet' + (useFast ? '?fast=1' : ''),
          null,
          {
            sensitive: true,
            timeoutMs,
            // Bypass GET dedupe on retries so a hung first attempt cannot block recovery.
            force: Boolean(opts.force) || attempt > 1,
            skipDedupe: attempt > 1,
            signal: opts.signal,
          }
        );
      } catch (err) {
        lastErr = err;
        if (err?.code === 'REQUEST_ABORTED') break;
        const retryable = err?.code === 'REQUEST_TIMEOUT' || err?.code === 'NETWORK_ERROR';
        if (!retryable || attempt >= maxAttempts) break;
        const waitMs = Math.min(2500, 400 * (2 ** (attempt - 1)));
        console.warn(
          `[Dashboard] wallet fetch attempt ${attempt}/${maxAttempts} failed (${err.code}); retry in ${waitMs}ms`
        );
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
    throw lastErr || new Error('Balance unavailable');
  },

  async loadWallet(opts = {}) {
    if (!Auth.isLoggedIn()) return;
    const force = Boolean(opts.force);
    // Soft loads default to fast Turso balances; force+full does HD scan.
    if (opts.fast == null && opts.full == null && !force) {
      opts = { ...opts, fast: true };
    }
    if (!force && this._isFresh('wallet')) {
      if (this.renderWalletBalancesFromCache()) {
        this.updatePagoIssueSummary();
        return;
      }
    }

    if (Auth.needsPinUnlock()) {
      this.setHomeWalletBalanceDisplay('🔒 Locked');
      if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
        this.setUsdtWalletBalancePlaceholders('🔒 Locked');
      }
      this.openPinUnlockModal();
      return;
    }

    const showSkeleton = !opts.silent && this.walletUsdt == null;
    if (showSkeleton) this.setBalanceLoading(true);

    return this._withInflight('wallet', async () => {
      if (!force && this._isFresh('wallet') && this.renderWalletBalancesFromCache()) {
        this.setBalanceLoading(false);
        return;
      }

      try {
        const data = await this._fetchWalletPayload(opts);
        this.renderWalletBalances(data);
        this.walletUsdt = data.balance_usdt;
        this.walletUsdtLocked = data.balance_usdt_locked || 0;
        this.saveWalletCache(data);
        this.setBalanceLoading(false);
        this._markFetched('wallet');
        this.updatePagoIssueSummary();
        this.applySessionUserToUI();
        if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
          this.syncUsdtWalletBalancesFromPayload(data);
        }
      } catch (err) {
        this.setBalanceLoading(false);
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
          this.setHomeWalletBalanceDisplay('🔒 Locked');
          if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
            this.setUsdtWalletBalancePlaceholders('🔒 Locked');
          }
          this.openPinUnlockModal();
          return;
        }

        // Prefer any known balance (memory or session cache) over a timeout banner.
        if (this.renderWalletBalancesFromCache() || this.applyCachedWallet()) {
          console.warn('[Dashboard] wallet load failed — showing cached balance:', err.message);
          return;
        }

        const message = err.code === 'REQUEST_TIMEOUT'
          ? 'Balance timed out — tap Refresh'
          : (err.message || 'Balance unavailable');
        this.setHomeWalletBalanceDisplay(message);
        if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'usdt-wallet') {
          this.setUsdtWalletBalancePlaceholders(message);
        }
        console.warn('[Dashboard] wallet load failed:', err.message);
      }
    }, { force });
  },

  _createPagoCardRequestGuard() {
    let inFlight = false;
    return {
      get busy() { return inFlight; },
      tryStart() {
        if (inFlight) return false;
        inFlight = true;
        return true;
      },
      end() { inFlight = false; },
    };
  },

  bindPagoCardUi() {
    if (this._pagoCardBound) return;
    this._pagoCardBound = true;
    if (!this._pagoCardRequestGuard) {
      this._pagoCardRequestGuard = window.EisyHooks?.submitBusy?.createInFlightGuard?.()
        || this._createPagoCardRequestGuard();
    }
    this.pagoDetailRevealed = false;
    this.pagoWalletInfo = null;
    this.pagoWalletTarget = null;
    this.pago3dsEvents = [];
    this.pago3dsKnownIds = new Set();
    $('pagoCardRequestForm')?.addEventListener('submit', (e) => this.submitPagoCardRequest(e));
    $('pagoCardInitialLoad')?.addEventListener('input', () => this.updatePagoIssueSummary());
    $('pagoCardTopupForm')?.addEventListener('submit', (e) => this.submitPagoCardTopup(e));
    $('pagoCardTopupForm')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-pago-topup-quick]');
      if (!chip) return;
      const input = $('pagoTopupAmount');
      if (input) input.value = chip.dataset.pagoTopupQuick || '';
      this.markPagoTopupQuick(chip.dataset.pagoTopupQuick);
      this.updatePagoTopupPreview();
    });
    $('pagoTopupAmount')?.addEventListener('input', () => {
      this.markPagoTopupQuick($('pagoTopupAmount')?.value);
      this.updatePagoTopupPreview();
    });
    $('pagoCardTopupOpenBtn')?.addEventListener('click', () => this.openPagoTopupModal());
    $('pagoTopupModalClose')?.addEventListener('click', () => this.closePagoTopupModal());
    $('pagoTopupCancel')?.addEventListener('click', () => this.closePagoTopupModal());
    $('pagoTopupModal')?.addEventListener('click', (e) => {
      if (e.target === $('pagoTopupModal')) this.closePagoTopupModal();
    });
    $('pagoCardWithdrawOpenBtn')?.addEventListener('click', () => this.openPagoWithdrawModal());
    $('pagoCardWithdrawForm')?.addEventListener('submit', (e) => this.submitPagoCardWithdraw(e));
    $('pagoWithdrawAmount')?.addEventListener('input', () => this.updatePagoWithdrawPreview());
    $('pagoWithdrawModalClose')?.addEventListener('click', () => this.closePagoWithdrawModal());
    $('pagoWithdrawCancel')?.addEventListener('click', () => this.closePagoWithdrawModal());
    $('pagoWithdrawModal')?.addEventListener('click', (e) => {
      if (e.target === $('pagoWithdrawModal')) this.closePagoWithdrawModal();
    });
    $('pagoCardBlockBtn')?.addEventListener('click', () => this.submitPagoCardBlock());
    $('pagoCardUnblockBtn')?.addEventListener('click', () => this.submitPagoCardUnblock());
    $('pagoCardTerminateOpenBtn')?.addEventListener('click', () => this.openPagoTerminateModal());
    $('pagoTerminateModalClose')?.addEventListener('click', () => this.closePagoTerminateModal());
    $('pagoTerminateCancel')?.addEventListener('click', () => this.closePagoTerminateModal());
    $('pagoTerminateConfirm')?.addEventListener('click', () => this.confirmPagoTerminate());
    $('pagoTerminateModal')?.addEventListener('click', (e) => {
      if (e.target === $('pagoTerminateModal')) this.closePagoTerminateModal();
    });
    $('pagoCardRevealBtn')?.addEventListener('click', () => this.togglePagoCardReveal());
    $('pagoCardCopyNumberBtn')?.addEventListener('click', () => this.copyPagoCard());
    $('pago3dsCopyBtn')?.addEventListener('click', () => this.copyPago3dsCode());
    $('pago3dsRefreshBtn')?.addEventListener('click', () => this.refreshPago3dsCode());
    $('pagoTxOpenBtn')?.addEventListener('click', () => this.openPagoTxModal());
    $('pagoTxModalClose')?.addEventListener('click', () => this.closePagoTxModal());
    $('pagoTxModal')?.addEventListener('click', (e) => {
      if (e.target === $('pagoTxModal')) this.closePagoTxModal();
    });
    $('pagoTxRefreshBtn')?.addEventListener('click', () => {
      const card = this.getSelectedPagoCard();
      if (card) this.loadPagoCardTransactions(card.id).catch(() => {});
    });
    $('pagoAddAppleWalletBtn')?.addEventListener('click', () => this.openPagoWalletGuide('apple'));
    $('pagoAddGooglePayBtn')?.addEventListener('click', () => this.openPagoWalletGuide('google'));
    $('pagoWalletModalClose')?.addEventListener('click', () => this.closePagoWalletModal());
    $('pagoWalletCopyAllBtn')?.addEventListener('click', () => this.copyPagoWalletDetails());
    $('pagoWalletCopyNumberBtn')?.addEventListener('click', () => this.copyPagoWalletField('number'));
    $('pagoWalletCopyExpiryBtn')?.addEventListener('click', () => this.copyPagoWalletField('expiry'));
    $('pagoWalletCopyCvvBtn')?.addEventListener('click', () => this.copyPagoWalletField('cvv'));
    $('pagoWalletOpenAppBtn')?.addEventListener('click', () => this.openPagoWalletDestination());
    $('pagoWalletModal')?.addEventListener('click', (e) => {
      if (e.target === $('pagoWalletModal')) this.closePagoWalletModal();
    });
    $('pagoCardStage')?.addEventListener('click', (e) => {
      const stepBtn = e.target.closest('[data-pago-step]');
      if (stepBtn && stepBtn.closest('#pagoCardCarousel')) {
        this.stepPagoCard(Number(stepBtn.getAttribute('data-pago-step')) || 0);
        return;
      }
      const btn = e.target.closest('[data-pago-view]');
      if (!btn || !btn.closest('#pagoCardList')) return;
      this.selectPagoCard(btn.getAttribute('data-pago-view'));
    });
    $('pagoCardList')?.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        this.stepPagoCard(1);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.stepPagoCard(-1);
      }
    });
  },

  selectPagoCard(cardId) {
    const cards = this.allCards || [];
    const idx = cards.findIndex((card) => String(card.id) === String(cardId));
    if (idx < 0) return;
    this.activeCardIndex = idx;
    this.pagoDetailRevealed = false;
    this.pagoWalletInfo = null;
    this.paintPagoCardSwitcher();
    this.openPagoCardDetail(cards[idx].id, cards[idx]);
  },

  stepPagoCard(delta) {
    const cards = this.allCards || [];
    if (cards.length < 2 || !delta) return;
    const next = (this.activeCardIndex + delta + cards.length) % cards.length;
    this.selectPagoCard(cards[next].id);
  },

  stopPago3dsPoll() {
    if (this._pago3dsPollTimer) {
      clearInterval(this._pago3dsPollTimer);
      this._pago3dsPollTimer = null;
    }
    this._pago3dsPollUntil = 0;
  },

  /**
   * While the card detail is open, re-read stored 3DS codes often so a webhook
   * (or email) arrival shows on screen without tapping Refresh. Periodically
   * also asks the API to scan Pagocards transaction/detail payloads for OTPs.
   */
  startPago3dsPoll(cardId) {
    this.stopPago3dsPoll();
    if (!cardId) return;
    const limitMs = this.PAGO_3DS_POLL_LIMIT_MS || 300000;
    const everyMs = this.PAGO_3DS_POLL_MS || 5000;
    const providerEvery = Math.max(2, Number(this.PAGO_3DS_PROVIDER_EVERY) || 6);
    this._pago3dsPollCardId = String(cardId);
    this._pago3dsPollUntil = Date.now() + limitMs;
    this._pago3dsPollTicks = 0;
    this._pago3dsPollTimer = setInterval(() => {
      if (Date.now() >= this._pago3dsPollUntil) {
        this.stopPago3dsPoll();
        return;
      }
      if (String(this._pago3dsPollCardId) !== String(cardId)) return;
      if (this._pago3dsInFlight) return;
      const panel = $('pagoCardDetailPanel');
      if (!panel || panel.classList.contains('hidden')) {
        this.stopPago3dsPoll();
        return;
      }
      this._pago3dsPollTicks = (this._pago3dsPollTicks || 0) + 1;
      const refresh = this._pago3dsPollTicks % providerEvery === 0;
      this.loadPago3dsEvents(cardId, { silent: true, refresh }).catch(() => {});
    }, everyMs);
  },

  openPagoTxModal() {
    const card = this.getSelectedPagoCard?.() || null;
    const modal = $('pagoTxModal');
    if (!modal || !card) return;
    const line = $('pagoTxCardLine');
    if (line) {
      const brand = card.brand || card.product_code || 'Card';
      line.textContent = `${brand} · •••• ${card.last4 || '????'}`;
    }
    modal.classList.remove('hidden');
    this.loadPagoCardTransactions(card.id).catch(() => {});
  },

  closePagoTxModal() {
    $('pagoTxModal')?.classList.add('hidden');
  },

  refreshPago3dsCode() {
    const card = this.getSelectedPagoCard?.() || null;
    const cardId = card?.id || this._pago3dsPollCardId;
    if (!cardId || this._pago3dsInFlight) return;
    this.loadPago3dsEvents(cardId, { silent: false, refresh: true }).catch(() => {});
  },

  setPago3dsRefreshing(on) {
    const btn = $('pago3dsRefreshBtn');
    if (!btn) return;
    btn.disabled = Boolean(on);
    btn.setAttribute('aria-busy', on ? 'true' : 'false');
    const key = on ? 'pago_3ds_refreshing' : 'pago_3ds_refresh';
    btn.setAttribute('data-i18n', key);
    const fallback = on ? 'Refreshing…' : 'Refresh Code';
    btn.textContent = (typeof I18n !== 'undefined' && I18n.t) ? I18n.t(key) : this.i18nText(key, fallback);
  },

  async loadPago3dsEvents(cardId, { silent = true, refresh = false } = {}) {
    if (!cardId || !Auth.isLoggedIn()) return null;
    if (Auth.needsPinUnlock()) {
      this.renderPago3dsPanel(this.pago3dsEvents || []);
      return null;
    }
    const requestId = String(cardId);
    if (this._pago3dsInFlight && this._pago3dsRequestId === requestId) return null;
    this._pago3dsRequestId = requestId;
    this._pago3dsInFlight = true;
    if (refresh) this.setPago3dsRefreshing(true);
    try {
      const path = `/api/user/cards/${cardId}/3ds${refresh ? '?refresh=1' : ''}`;
      const data = await Auth.api('GET', path, null, {
        sensitive: true,
        // Local Turso reads need headroom under load; provider refresh can hit
        // two Pagocards GETs (≈12s each, parallel) plus DB writes.
        timeoutMs: refresh ? 45000 : 20000,
        // Background poll / silent open must not Telegram-storm on slow paths.
        suppressErrorReport: silent,
      });
      if (this._pago3dsRequestId !== requestId) return data;
      const events = Array.isArray(data.events) ? data.events : [];
      const prevIds = this._pago3dsSeenByCard?.[requestId] || new Set();
      const incoming = events.filter((ev) => ev?.otp && !prevIds.has(String(ev.id)));
      this.pago3dsEvents = events;
      this.pago3dsKnownIds = new Set(events.map((ev) => String(ev.id)));
      this._pago3dsSeenByCard = this._pago3dsSeenByCard || {};
      this._pago3dsSeenByCard[requestId] = this.pago3dsKnownIds;
      this.renderPago3dsPanel(events);

      for (const ev of incoming) {
        // Toast on first sight of any code (prevIds empty) and on newly arrived codes.
        this.toast(
          this.i18nText('pago_3ds_toast', 'New 3D Secure code'),
          'ok',
          ev.otp
        );
        if (!ev.seen_at && ev.id) {
          Auth.api('POST', `/api/user/cards/3ds/${ev.id}/seen`, {}, { sensitive: true })
            .catch(() => {});
        }
      }
      return data;
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
        this.stopPago3dsPoll();
        if (!silent) this.openPinUnlockModal();
        return null;
      }
      console.warn('[Dashboard] 3DS poll:', err.message || err);
      if (!silent) this.toast(err.message || 'Could not refresh 3DS code', 'error');
      return null;
    } finally {
      if (this._pago3dsRequestId === requestId) {
        this._pago3dsInFlight = false;
        this.setPago3dsRefreshing(false);
      }
    }
  },

  renderPago3dsPanel(events) {
    const panel = $('pago3dsPanel');
    if (!panel) return;
    panel.hidden = false;
    const withOtp = (events || []).filter((ev) => ev && ev.otp);
    const latest = withOtp[0] || null;
    const codeEl = $('pago3dsCode');
    const metaEl = $('pago3dsMeta');
    const listEl = $('pago3dsList');
    const copyBtn = $('pago3dsCopyBtn');

    panel.classList.toggle('has-code', Boolean(latest?.otp));
    if (codeEl) codeEl.textContent = latest?.otp || '————';
    if (copyBtn) copyBtn.disabled = !latest?.otp;
    this._pago3dsLatestOtp = latest?.otp || null;

    if (metaEl) {
      if (!latest) {
        metaEl.textContent = this.i18nText('pago_3ds_empty', 'No active verification codes for this card.');
      } else {
        const bits = [];
        if (latest.merchant_name) {
          bits.push(`${this.i18nText('pago_3ds_merchant', 'Merchant')}: ${latest.merchant_name}`);
        }
        if (latest.transaction_amount) {
          const cur = latest.transaction_currency || '';
          bits.push(`${this.i18nText('pago_3ds_amount', 'Amount')}: ${latest.transaction_amount}${cur ? ` ${cur}` : ''}`);
        }
        if (latest.received_at) bits.push(latest.received_at);
        metaEl.textContent = bits.join(' · ');
      }
    }

    if (listEl) listEl.innerHTML = '';
  },

  async copyPago3dsCode() {
    const otp = this._pago3dsLatestOtp;
    if (!otp) return;
    await this.copyToClipboard(String(otp));
    this.copyToast(this.i18nText('pago_3ds_copied', '3D Secure code copied'));
  },

  i18nText(key, fallback) {
    return (typeof t === 'function' ? t(key) : null) || fallback;
  },

  formatPagoTxDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return date.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  },

  formatPagoTxAmount(tx) {
    const amount = Number(tx?.amount);
    if (!Number.isFinite(amount)) return '—';
    const currency = String(tx?.currency || 'USD').toUpperCase();
    const formatted = Math.abs(amount).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const sign = amount < 0 ? '-' : '';
    if (currency === 'USD') return `${sign}$${formatted}`;
    return `${sign}${formatted} ${currency}`;
  },

  renderPagoCardTransactions(transactions, { message } = {}) {
    const list = $('pagoTxList');
    const meta = $('pagoTxMeta');
    if (!list) return;
    const rows = Array.isArray(transactions) ? transactions : [];
    if (!rows.length) {
      list.innerHTML = '';
      if (meta) {
        meta.textContent = message || this.i18nText('pago_tx_empty', 'No transactions for this card yet.');
      }
      return;
    }
    if (meta) {
      meta.textContent = this.i18nText('pago_tx_count', '{n} recent transactions')
        .replace('{n}', String(rows.length));
    }
    const labels = {
      completed: this.i18nText('pago_tx_status_completed', 'Completed'),
      pending: this.i18nText('pago_tx_status_pending', 'Pending'),
      declined: this.i18nText('pago_tx_status_declined', 'Declined'),
      refunded: this.i18nText('pago_tx_status_refunded', 'Refunded'),
      unknown: this.i18nText('pago_tx_status_unknown', 'Unknown'),
    };
    list.innerHTML = rows.map((tx) => {
      const status = labels[tx.status] ? String(tx.status) : 'unknown';
      const merchant = tx.merchant || this.i18nText('pago_tx_merchant_unknown', 'Card payment');
      return `<li class="pago-tx-item">
        <span class="pago-tx-merchant">${this.escapeHtml(merchant)}</span>
        <time class="pago-tx-date" datetime="${this.escapeAttr(tx.date || '')}">${this.escapeHtml(this.formatPagoTxDate(tx.date))}</time>
        <span class="pago-tx-amount${Number(tx.amount) < 0 ? ' is-credit' : ''}">${this.escapeHtml(this.formatPagoTxAmount(tx))}</span>
        <span class="pago-tx-status is-${status}">${this.escapeHtml(labels[status])}</span>
      </li>`;
    }).join('');
  },

  async loadPagoCardTransactions(cardId) {
    const list = $('pagoTxList');
    const meta = $('pagoTxMeta');
    if (!list || !cardId) return null;
    const requestId = String(cardId);
    this._pagoTxRequestId = requestId;
    if (meta) meta.textContent = this.i18nText('pago_tx_loading', 'Loading transactions…');
    list.innerHTML = '';
    const refreshBtn = $('pagoTxRefreshBtn');
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const data = await Auth.api('GET', `/api/user/cards/${cardId}/transactions`, null, {
        sensitive: true,
        timeoutMs: 14000,
      });
      if (this._pagoTxRequestId !== requestId) return data;
      this.renderPagoCardTransactions(data?.transactions || []);
      return data;
    } catch (err) {
      if (this._pagoTxRequestId !== requestId) return null;
      const timedOut = this.cardReadShouldRecover(err);
      const message = timedOut
        ? this.i18nText('pago_tx_timeout', 'Transactions timed out. Tap Refresh.')
        : (err?.message || this.i18nText('pago_tx_error', 'Could not load transactions.'));
      this.renderPagoCardTransactions([], { message });
      return null;
    } finally {
      if (this._pagoTxRequestId === requestId && refreshBtn) refreshBtn.disabled = false;
    }
  },

  detectPagoWalletPlatform() {
    const ua = String(navigator.userAgent || '').toLowerCase();
    if (/iphone|ipad|ipod/.test(ua)) return 'ios';
    if (/android/.test(ua)) return 'android';
    if (/mac os x|macintosh/.test(ua) && !('ontouchend' in document)) return 'macos';
    return 'other';
  },

  fallbackPagoWalletInfo(card = {}) {
    const product = String(card.product_code || '').toLowerCase();
    const isAtm = product.includes('atm');
    return {
      mode: 'manual_add',
      push_provisioning_available: false,
      network_support: { apple_pay: true, google_pay: true },
      contactless_google_pay: isAtm,
      deep_links: {
        google_wallet_web: 'https://pay.google.com/',
        google_wallet_play: 'https://play.google.com/store/apps/details?id=com.google.android.apps.walletnfcrel',
        apple_wallet_store: 'https://apps.apple.com/app/wallet/id1160481993',
      },
      google_pay: {
        contactless_hint: isAtm
          ? this.i18nText(
            'pago_wallet_atm_hint',
            'Visa ATM cards support contactless spend in Google Pay after you add the card.'
          )
          : null,
      },
    };
  },

  async loadPagoWalletInfo(card) {
    if (!card?.id) return this.fallbackPagoWalletInfo(card);
    try {
      const data = await Auth.api('GET', `/api/user/cards/${card.id}/wallet`, null, {
        sensitive: true,
        timeoutMs: 8000,
      });
      this.pagoWalletInfo = data.wallet || this.fallbackPagoWalletInfo(card);
      return this.pagoWalletInfo;
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') throw err;
      console.warn('[Dashboard] wallet capability:', err.message);
      this.pagoWalletInfo = this.fallbackPagoWalletInfo(card);
      return this.pagoWalletInfo;
    }
  },

  updatePagoWalletUi(card) {
    const atmHint = $('pagoWalletAtmHint');
    if (atmHint) {
      const info = this.pagoWalletInfo || this.fallbackPagoWalletInfo(card || {});
      const showAtm = Boolean(
        info.contactless_google_pay
        || info.google_pay?.contactless_hint
        || String(card?.product_code || '').toLowerCase().includes('atm')
      );
      atmHint.classList.toggle('hidden', !showAtm);
    }
    const status = String(card?.status || '').toLowerCase();
    const walletBlocked = status === 'frozen' || status === 'terminated' || this.isCardPending?.(card);
    ['pagoAddAppleWalletBtn', 'pagoAddGooglePayBtn'].forEach((id) => {
      const btn = $(id);
      if (!btn || btn.dataset.busy === '1') return;
      btn.disabled = Boolean(walletBlocked);
      btn.setAttribute('aria-disabled', walletBlocked ? 'true' : 'false');
    });
  },

  getPagoWalletGuideCopy(target) {
    const isApple = target === 'apple';
    return {
      title: this.i18nText(
        isApple ? 'pago_wallet_apple_title' : 'pago_wallet_google_title',
        isApple ? 'Add to Apple Wallet' : 'Add to Google Pay'
      ),
      lead: this.i18nText(
        isApple ? 'pago_wallet_apple_lead' : 'pago_wallet_google_lead',
        isApple
          ? 'Your card details are ready. Paste them into Wallet on your iPhone or Apple Watch.'
          : 'Your card details are ready. Paste them into Google Wallet / Google Pay on your phone.'
      ),
      steps: [
        this.i18nText(
          isApple ? 'pago_wallet_apple_step1' : 'pago_wallet_google_step1',
          'Tap Copy All Details below (card number, expiry, and CVV).'
        ),
        this.i18nText(
          isApple ? 'pago_wallet_apple_step2' : 'pago_wallet_google_step2',
          isApple
            ? 'Open the Wallet app, then tap the + button.'
            : 'Open Google Wallet (or Google Pay) and tap Add to Wallet.'
        ),
        this.i18nText(
          isApple ? 'pago_wallet_apple_step3' : 'pago_wallet_google_step3',
          isApple
            ? 'Choose Debit or Credit Card and paste or type the details.'
            : 'Choose Payment card and paste or type the details.'
        ),
        this.i18nText(
          isApple ? 'pago_wallet_apple_step4' : 'pago_wallet_google_step4',
          isApple
            ? 'Confirm with Face ID / Touch ID when Apple asks.'
            : 'Verify with the code Google sends if prompted.'
        ),
      ],
    };
  },

  fillPagoWalletFieldValues(card) {
    const parts = this.walletClipboardParts(card);
    const numberEl = $('pagoWalletNumberValue');
    if (numberEl) numberEl.textContent = parts.number ? this.formatCardNumber(parts.number) : '—';
    const expiryEl = $('pagoWalletExpiryValue');
    if (expiryEl) expiryEl.textContent = parts.expiry || '—';
    const cvvEl = $('pagoWalletCvvValue');
    if (cvvEl) cvvEl.textContent = parts.cvv || '—';
  },

  closePagoWalletModal() {
    $('pagoWalletModal')?.classList.add('hidden');
    this.pagoWalletTarget = null;
  },

  mergePagoSensitiveCard(local, data, selected) {
    const fromApi = data?.card && typeof data.card === 'object' ? data.card : null;
    const base = selected || fromApi || local || {};
    const url = this.resolvePagoPanUrl(fromApi)
      || this.resolvePagoPanUrl(base)
      || this.resolvePagoPanUrl(local);
    const trustedUrl = url && this.isTrustedPagoPanUrl(url) ? url : null;
    const pickFullPan = (...candidates) => {
      for (const value of candidates) {
        if (this.hasFullPagoPanDigits({ card_number: value })) return value;
      }
      return null;
    };
    const pickCvv = (...candidates) => {
      for (const value of candidates) {
        const digits = String(value || '').replace(/\D/g, '');
        if (digits.length >= 3) return digits;
      }
      return null;
    };
    const pickExp = (...candidates) => {
      for (const value of candidates) {
        const text = String(value || '').trim();
        if (text && text !== '—') return text;
      }
      return null;
    };
    const cardNumber = pickFullPan(fromApi?.card_number, base?.card_number, local?.card_number)
      || null;
    const cvv = pickCvv(fromApi?.cvv, base?.cvv, local?.cvv);
    const expDate = pickExp(fromApi?.exp_date, base?.exp_date, local?.exp_date);
    const merged = {
      ...local,
      ...base,
      ...(fromApi || {}),
      card_number: cardNumber
        || (this.hasFullPagoPanDigits(fromApi) ? fromApi.card_number : null)
        || (this.hasFullPagoPanDigits(base) ? base.card_number : null)
        || (this.hasFullPagoPanDigits(local) ? local.card_number : null)
        || fromApi?.card_number
        || base?.card_number
        || local?.card_number
        || null,
      cvv: cvv || null,
      exp_date: expDate || null,
      card_pan_url: fromApi?.card_pan_url ?? base.card_pan_url ?? local?.card_pan_url ?? trustedUrl,
      pan_view: fromApi?.pan_view || base.pan_view || local?.pan_view,
      pan_url_ready: Boolean(data?.pan_url_ready || fromApi?.pan_url_ready),
      pan_timed_out: Boolean(data?.timed_out),
      pan_provider_unavailable: Boolean(data?.provider_unavailable),
      secrets_ready: Boolean(
        data?.secrets_ready
        || fromApi?.secrets_ready
        || this.hasUsablePagoWalletSecrets({
          card_number: cardNumber,
          cvv,
          exp_date: expDate,
        })
      ),
      provider_error_code: data?.provider_error_code || null,
    };
    return merged;
  },

  hasUsablePagoWalletSecrets(card) {
    if (!card || this.isCardPending?.(card)) return false;
    const raw = String(card?.card_number || '').trim();
    if (!raw || /^SECURE/i.test(raw) || /^PENDING/i.test(raw)) return false;
    if (!this.hasFullPagoPanDigits(card)) return false;
    const cvv = String(card?.cvv || '').replace(/\D/g, '');
    if (cvv.length < 3) return false;
    const exp = this.normalizeWalletExpiry(card?.exp_date)
      || this.normalizeWalletExpiryFromParts(card?.expiry_month, card?.expiry_year);
    return Boolean(exp);
  },

  setPagoWalletButtonsBusy(on) {
    ['pagoAddAppleWalletBtn', 'pagoAddGooglePayBtn'].forEach((id) => {
      const btn = $(id);
      if (!btn) return;
      btn.disabled = Boolean(on);
      btn.setAttribute('aria-busy', on ? 'true' : 'false');
      if (on) btn.dataset.busy = '1';
      else delete btn.dataset.busy;
    });
  },

  promptPagoRevealForWallet(card) {
    this.pagoDetailRevealed = false;
    if (card) this.showPagoCardDetail(card);
    const revealBtn = $('pagoCardRevealBtn');
    revealBtn?.classList.add('is-attention');
    revealBtn?.focus?.();
    this.toast(
      this.i18nText(
        'pago_wallet_need_details',
        'Reveal or refresh card details before adding to a wallet.'
      ),
      'error'
    );
  },

  async ensurePagoCardSecrets(card, { forcePanRefresh = false } = {}) {
    const iframeMode = this.usesPagoPanIframe(card);
    if (
      !forcePanRefresh
      && !iframeMode
      && this.hasUsablePagoWalletSecrets(card)
    ) {
      return card;
    }
    if (!card?.id) return card;
    try {
      this.invalidateFetch('cards');
      const refreshQs = '?refresh=1';
      const data = await Auth.api('GET', `/api/user/cards/${card.id}${refreshQs}`, null, {
        sensitive: true,
        timeoutMs: 24000,
        force: true,
      });
      const selected = this.applyCardsPayload(data, {
        selectCardId: card.id,
        renderList: false,
      });
      const merged = this.mergePagoSensitiveCard(card, data, selected);
      return this.upsertPagoCardInList(merged);
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
        this.openPinUnlockModal();
        throw err;
      }
      throw err;
    }
  },

  async openPagoWalletGuide(target) {
    if (this._pagoWalletBusy) return;
    const selected = this.getSelectedPagoCard();
    if (!selected) {
      this.toast(this.i18nText('pago_wallet_need_details', 'Choose a card first'), 'error');
      return;
    }
    const status = String(selected.status || '').toLowerCase();
    if (status === 'frozen') {
      this.toast(
        this.i18nText(
          'pago_wallet_unblock_first',
          'Unblock the card first, then reveal details before adding to a wallet.'
        ),
        'error'
      );
      return;
    }
    if (status === 'terminated') {
      this.toast(
        this.i18nText('pago_wallet_need_details', 'This card cannot be added to a wallet.'),
        'error'
      );
      return;
    }

    this._pagoWalletBusy = true;
    this.setPagoWalletButtonsBusy(true);
    try {
      const card = await this.ensurePagoCardSecrets(selected, { forcePanRefresh: true });
      if (!this.hasUsablePagoWalletSecrets(card)) {
        if (this.usesPagoPanIframe(card)) {
          this.pagoDetailRevealed = true;
          this._pagoPanRevealBusy = false;
          this.showPagoCardDetail(card);
          this.toast(
            this.i18nText(
              'pago_wallet_iframe_hint',
              'Copy the card number and CVV from the secure frame, then add them in your wallet app.'
            ),
            'info'
          );
          return;
        }
        this.promptPagoRevealForWallet(card);
        return;
      }

      this.pagoDetailRevealed = true;
      this.showPagoCardDetail(card);
      await this.loadPagoWalletInfo(card);
      this.updatePagoWalletUi(card);

      this.pagoWalletTarget = target === 'google' ? 'google' : 'apple';
      const copy = this.getPagoWalletGuideCopy(this.pagoWalletTarget);
      if ($('pagoWalletModalTitle')) $('pagoWalletModalTitle').textContent = copy.title;
      if ($('pagoWalletModalLead')) $('pagoWalletModalLead').textContent = copy.lead;
      const steps = $('pagoWalletModalSteps');
      if (steps) {
        steps.innerHTML = copy.steps.map((step) => `<li>${this.escapeHtml(step)}</li>`).join('');
      }
      this.fillPagoWalletFieldValues(card);
      $('pagoWalletModal')?.classList.remove('hidden');
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
        this.queueSensitiveAction(() => this.openPagoWalletGuide(target));
        this.openPinUnlockModal();
        return;
      }
      this.toast(
        this.cardTimeoutMessage(err) || err.message || 'Could not prepare wallet add',
        'error'
      );
    } finally {
      this._pagoWalletBusy = false;
      this.setPagoWalletButtonsBusy(false);
    }
  },

  async copyPagoWalletDetails({ silentToast = false } = {}) {
    let card = this.getSelectedPagoCard();
    if (!this.hasUsablePagoWalletSecrets(card)) {
      try {
        card = await this.ensurePagoCardSecrets(card, { forcePanRefresh: true });
      } catch (err) {
        if (err?.code === 'SENSITIVE_AUTH_REQUIRED') {
          this.queueSensitiveAction(() => this.copyPagoWalletDetails({ silentToast }));
          this.openPinUnlockModal();
          return false;
        }
        if (!silentToast) {
          this.toast(
            this.cardTimeoutMessage(err)
              || this.i18nText(
                'pago_wallet_need_details',
                'Reveal or refresh card details before adding to a wallet.'
              ),
            'error'
          );
        }
        return false;
      }
    }
    if (!this.hasUsablePagoWalletSecrets(card)) {
      if (!silentToast) this.promptPagoRevealForWallet(card);
      return false;
    }
    this.pagoDetailRevealed = true;
    this.showPagoCardDetail(card);
    try {
      await this.copyToClipboard(this.formatWalletClipboard(card));
    } catch (err) {
      // Clipboard can fail without window focus (mobile WebView / headless).
      // Details stay revealed on the plastic card so the user can still copy manually.
      if (!silentToast) {
        this.toast(
          this.i18nText(
            'pago_wallet_copy_failed',
            'Could not auto-copy. Card details are shown — copy them manually into your wallet app.'
          ),
          'error'
        );
      }
      console.warn('[Dashboard] wallet clipboard:', err?.message || err);
      return false;
    }
    if (!silentToast) {
      this.copyToast(
        this.i18nText('pago_wallet_copied', 'Card details copied — paste them in your wallet app')
      );
    }
    return true;
  },

  async copyPagoWalletField(field) {
    let card = this.getSelectedPagoCard();
    if (!this.hasUsablePagoWalletSecrets(card)) {
      try {
        card = await this.ensurePagoCardSecrets(card, { forcePanRefresh: true });
      } catch (err) {
        if (err?.code === 'SENSITIVE_AUTH_REQUIRED') {
          this.queueSensitiveAction(() => this.copyPagoWalletField(field));
          this.openPinUnlockModal();
          return false;
        }
        this.toast(
          this.cardTimeoutMessage(err)
            || this.i18nText(
              'pago_wallet_need_details',
              'Reveal or refresh card details before adding to a wallet.'
            ),
          'error'
        );
        return false;
      }
    }
    const parts = this.walletClipboardParts(card);
    const value = parts[field];
    if (!value) {
      this.promptPagoRevealForWallet(card);
      return false;
    }
    const notices = {
      number: ['pago_wallet_copied_number', 'Card number copied'],
      expiry: ['pago_wallet_copied_expiry', 'Expiry copied'],
      cvv: ['pago_wallet_copied_cvv', 'CVV copied'],
    };
    const notice = notices[field];
    if (!notice) return false;
    try {
      await this.copyToClipboard(value);
    } catch (err) {
      this.toast(
        this.i18nText(
          'pago_wallet_copy_failed',
          'Could not auto-copy. Card details are shown — copy them manually into your wallet app.'
        ),
        'error'
      );
      console.warn('[Dashboard] wallet field clipboard:', err?.message || err);
      return false;
    }
    this.copyToast(this.i18nText(notice[0], notice[1]));
    return true;
  },

  openPagoWalletDestination() {
    const info = this.pagoWalletInfo || this.fallbackPagoWalletInfo(this.getSelectedPagoCard() || {});
    const links = info.deep_links || {};
    const platform = this.detectPagoWalletPlatform();
    const target = this.pagoWalletTarget || 'apple';
    let url = null;
    if (target === 'google') {
      url = platform === 'android'
        ? (links.google_wallet_play || links.google_wallet_web)
        : (links.google_wallet_web || links.google_wallet_play);
    } else if (platform === 'ios' || platform === 'macos') {
      url = links.apple_wallet_store || null;
    } else {
      url = links.apple_wallet_store || links.google_wallet_web || null;
    }
    if (url) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    this.toast(
      this.i18nText(
        target === 'google' ? 'pago_wallet_google_step2' : 'pago_wallet_apple_step2',
        'Open your wallet app on this device.'
      ),
      'ok'
    );
  },

  getSelectedPagoCard() {
    const panel = $('pagoCardDetailPanel');
    const id = panel?.dataset.cardId;
    if (!id) return null;
    return (this.allCards || []).find((card) => String(card.id) === String(id)) || null;
  },

  resolvePagoNetwork(card) {
    const blob = `${card?.brand || ''} ${card?.product_code || ''}`.toLowerCase();
    if (blob.includes('master') || blob.includes('536')) return 'mastercard';
    if (blob.includes('atm')) return 'atm';
    return 'visa';
  },

  pagoNetworkClass(network) {
    if (network === 'mastercard') return 'is-mastercard';
    if (network === 'atm') return 'is-atm';
    return 'is-visa';
  },

  maskPagoNumber(card) {
    const last4 = String(card?.last4 || '').replace(/\D/g, '').slice(-4) || '••••';
    return `•••• •••• •••• ${last4}`;
  },

  hasFullPagoPanDigits(card) {
    const raw = String(card?.card_number || '').replace(/\s/g, '');
    const digits = raw.replace(/\D/g, '');
    return digits.length >= 12;
  },

  usesPagoPanIframe(card) {
    if (!card || this.isCardPending(card)) return false;
    if (card.pan_view === 'iframe') return true;
    /** Hosted PAN page: one-time URL when JSON PAN is not available */
    if (card.provider === 'pago' && this.resolvePagoPanUrl(card) && !this.hasFullPagoPanDigits(card)) {
      return true;
    }
    return false;
  },

  resolvePagoPanUrl(card) {
    const nested = card?.secure_view && typeof card.secure_view === 'object' ? card.secure_view : null;
    const candidates = [
      card?.card_pan_url,
      card?.cardPanUrl,
      card?.pan_url,
      card?.secure_pan_url,
      card?.card_pan_view_url,
      card?.display_url,
      card?.pan_view_url,
      card?.card_pan_link,
      nested?.url,
      nested?.card_pan_url,
    ];
    for (const raw of candidates) {
      const s = String(raw || '').trim();
      if (s.startsWith('https://')) return s;
    }
    let metadata = card?.metadata;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch (_) { metadata = null; }
    }
    if (metadata && typeof metadata === 'object') {
      const fromMeta = String(
        metadata.card_pan_url || metadata.cardPanUrl || metadata.pan_url || ''
      ).trim();
      if (fromMeta.startsWith('https://')) return fromMeta;
    }
    return '';
  },

  setPagoPanIframeMessages({ hasUrl = false } = {}) {
    const hint = $('pagoCardPanHint');
    const pending = $('pagoCardPanFramePending');
    if (hint) {
      hint.textContent = this.i18nText(
        'pago_pan_iframe_hint',
        'Tap the eye icon on the card to load your card number and CVV in the secure Pagocards frame below.'
      );
    }
    if (pending) {
      pending.textContent = this.i18nText(
        'pago_pan_iframe_pending',
        'Secure card view is loading… Tap View details or the eye icon to refresh.'
      );
      pending.classList.toggle('hidden', hasUrl);
    }
  },

  mountPagoPanIframeSrc(frame, url) {
    if (!frame || !url) return;
    if (!this.isTrustedPagoPanUrl(url)) {
      const pending = $('pagoCardPanFramePending');
      if (pending) {
        pending.classList.remove('hidden');
        pending.textContent = this.i18nText(
          'pago_pan_iframe_load_failed',
          'Could not load the secure card view. Tap the eye icon to try again.'
        );
      }
      console.warn('[Dashboard] rejected untrusted card_pan_url host');
      return;
    }
    const pending = $('pagoCardPanFramePending');
    frame.classList.add('is-loading');
    frame.classList.remove('hidden');
    pending?.classList.remove('hidden');
    if (this._pagoPanFrameLoadTimer) {
      clearTimeout(this._pagoPanFrameLoadTimer);
      this._pagoPanFrameLoadTimer = null;
    }
    const onDone = () => {
      frame.classList.remove('is-loading');
      pending?.classList.add('hidden');
      if (this._pagoPanFrameLoadTimer) {
        clearTimeout(this._pagoPanFrameLoadTimer);
        this._pagoPanFrameLoadTimer = null;
      }
    };
    frame.addEventListener('load', onDone, { once: true });
    this._pagoPanFrameLoadTimer = setTimeout(() => {
      if (!frame.classList.contains('is-loading')) return;
      frame.classList.remove('is-loading');
      if (pending) {
        pending.classList.remove('hidden');
        pending.textContent = this.i18nText(
          'pago_pan_iframe_load_failed',
          'Could not load the secure card view. Tap the eye icon to try again.'
        );
      }
    }, 12000);
    const current = frame.getAttribute('src') || '';
    if (current === url) {
      /* Same href after a one-time link reuse — append cache buster without dropping signed #fragment */
      try {
        const u = new URL(url);
        const h = u.hash ? u.hash.slice(1) : '';
        u.hash = h ? `${h}&_=${Date.now()}` : `_=${Date.now()}`;
        frame.setAttribute('src', u.href);
      } catch (_) {
        const sep = url.includes('#') ? '&' : '#';
        frame.setAttribute('src', `${url}${sep}_=${Date.now()}`);
      }
      return;
    }
    frame.removeAttribute('sandbox');
    frame.setAttribute('src', url);
  },

  renderPagoPanIframe(card) {
    const secure = $('pagoCardPanSecure');
    const legacy = $('pagoCardLegacyPanFields');
    const frame = $('pagoCardPanFrame');
    const pending = $('pagoCardPanFramePending');
    const hint = $('pagoCardPanHint');
    const useIframe = this.usesPagoPanIframe(card);
    legacy?.classList.toggle('hidden', useIframe);
    secure?.classList.toggle('hidden', !useIframe);
    $('pagoCardCopyNumberBtn')?.classList.toggle('hidden', useIframe);
    if (!useIframe) {
      if (frame) {
        frame.removeAttribute('src');
        frame.classList.add('hidden');
        frame.classList.remove('is-loading');
      }
      $('pagoCardPanFramePending')?.classList.add('hidden');
      return;
    }
    const url = this.resolvePagoPanUrl(card);
    const trustedUrl = url && this.isTrustedPagoPanUrl(url) ? url : '';
    const revealed = Boolean(this.pagoDetailRevealed);
    const loadingPan = Boolean(this._pagoPanRevealBusy);
    const frameLoading = Boolean(frame?.classList.contains('is-loading'));
    const shouldShowFrame = Boolean(trustedUrl) && revealed;

    if (hint) {
      hint.classList.toggle('hidden', shouldShowFrame && !frameLoading);
    }
    if (pending) {
      if (!revealed) {
        pending.classList.add('hidden');
      } else if (loadingPan || (revealed && !trustedUrl)) {
        pending.classList.remove('hidden');
        pending.textContent = card?.pan_timed_out
          ? this.i18nText(
            'pago_pan_iframe_load_failed',
            'Could not load the secure card view. Tap the eye icon to try again.'
          )
          : this.i18nText(
            'pago_pan_iframe_pending',
            'Secure card view is loading… Tap View details or the eye icon to refresh.'
          );
      } else if (shouldShowFrame && !frameLoading) {
        pending.classList.add('hidden');
      }
    }

    if (frame) {
      if (shouldShowFrame) {
        this.mountPagoPanIframeSrc(frame, trustedUrl);
      } else if (!loadingPan) {
        frame.removeAttribute('src');
        frame.classList.add('hidden');
        frame.classList.remove('is-loading');
      }
    }
  },

  async togglePagoCardReveal() {
    const card = this.getSelectedPagoCard();
    if (!card) return;
    const next = !this.pagoDetailRevealed;
    if (!next) {
      this.pagoDetailRevealed = false;
      this._pagoPanRevealBusy = false;
      this.showPagoCardDetail(card);
      return;
    }
    const iframeMode = this.usesPagoPanIframe(card);
    if (iframeMode) {
      this.pagoDetailRevealed = true;
      this._pagoPanRevealBusy = true;
      this.showPagoCardDetail(card);
      let full = card;
      try {
        full = await this.ensurePagoCardSecrets(card, { forcePanRefresh: true });
      } catch (err) {
        this._pagoPanRevealBusy = false;
        if (err?.code === 'SENSITIVE_AUTH_REQUIRED') {
          this.queueSensitiveAction(() => this.togglePagoCardReveal());
          this.showPagoCardDetail(card);
          return;
        }
        this.toast(
          this.cardTimeoutMessage(err) || err.message || 'Could not show card details',
          'error'
        );
        this.showPagoCardDetail(card);
        return;
      } finally {
        this._pagoPanRevealBusy = false;
      }
      full = this.upsertPagoCardInList(full);
      if (!this.resolvePagoPanUrl(full)) {
        this.toast(this.i18nText(
          full?.pan_provider_unavailable ? 'pago_network_error' : 'pago_pan_iframe_pending',
          full?.pan_provider_unavailable
            ? 'Could not reach Pagocards. Check your connection and tap the eye icon to try again.'
            : 'Secure card view is loading… Tap View details or the eye icon to refresh.'
        ), 'error');
        this.showPagoCardDetail(full);
        return;
      }
      this.pagoDetailRevealed = true;
      this.showPagoCardDetail(full);
      return;
    }

    let full = card;
    try {
      if (!this.hasUsablePagoWalletSecrets(card)) {
        full = await this.ensurePagoCardSecrets(card, { forcePanRefresh: true });
      }
    } catch (err) {
      if (err?.code === 'SENSITIVE_AUTH_REQUIRED') {
        this.queueSensitiveAction(() => this.togglePagoCardReveal());
        return;
      }
      this.toast(
        this.cardTimeoutMessage(err) || err.message || 'Could not show card details',
        'error'
      );
      return;
    }
    if (!this.hasUsablePagoWalletSecrets(full)) {
      this.toast(
        this.cardTimeoutMessage({
          code: full?.provider_error_code || (full?.pan_provider_unavailable ? 'PAGO_CARD_RETRIEVE_FAILED' : ''),
          message: full?.pan_timed_out ? 'timeout' : 'Unable to retrieve card.',
        })
          || this.i18nText(
            'pago_retrieve_error',
            'Card details are temporarily unavailable. Tap the eye icon to try again.'
          ),
        'error'
      );
      this.showPagoCardDetail(full);
      return;
    }
    this.pagoDetailRevealed = true;
    this.upsertPagoCardInList(full);
    this.showPagoCardDetail(full);
  },

  prefillPagoCardRequest() {
    const email = $('pagoCardEmail');
    if (email && !email.value && Auth.user?.email) email.value = Auth.user.email;
    const parts = String(Auth.user?.name || '').trim().split(/\s+/).filter(Boolean);
    const first = $('pagoCardFirstName');
    const last = $('pagoCardLastName');
    if (first && !first.value && parts[0]) first.value = parts[0];
    if (last && !last.value && parts.length > 1) last.value = parts.slice(1).join(' ');
    this.refreshPagoIssueSummary();
  },

  pagoCardNetworkLabel(card) {
    const network = this.resolvePagoNetwork(card);
    if (network === 'mastercard') return 'Mastercard';
    if (network === 'atm') return 'ATM';
    return 'Visa';
  },

  pagoCardBalanceText(card) {
    if (card?.balance_usd == null || card.balance_usd === '') return '—';
    const amount = Number(card.balance_usd);
    if (!Number.isFinite(amount)) return '—';
    return `$${amount.toFixed(2)}`;
  },

  paintPagoCardSwitcher() {
    const list = $('pagoCardList');
    const carousel = $('pagoCardCarousel');
    const meta = $('pagoCardCarouselMeta');
    const heading = document.querySelector('#pagoCardStage .pago-card-stage-head h2');
    if (!list) return;
    const cards = this.allCards || [];
    if (this.activeCardIndex >= cards.length) this.activeCardIndex = 0;
    const many = cards.length > 1;
    carousel?.classList.toggle('hidden', !many);
    meta?.classList.toggle('hidden', !many);
    if (heading) {
      const key = many ? 'pago_cards_heading_many' : 'pago_cards_heading';
      heading.setAttribute('data-i18n', key);
      heading.textContent = this.i18nText(key, many ? 'Your virtual cards' : 'Your virtual card');
    }
    const prev = $('pagoCardPrev');
    const next = $('pagoCardNext');
    if (prev) prev.setAttribute('aria-label', this.i18nText('pago_card_prev', 'Previous card'));
    if (next) next.setAttribute('aria-label', this.i18nText('pago_card_next', 'Next card'));
    if (!many) {
      list.innerHTML = '';
      if (meta) meta.textContent = '';
      return;
    }
    list.innerHTML = cards.map((card, index) => {
      const last4 = this.escapeHtml(card.last4 || '••••');
      const label = this.escapeHtml(this.pagoCardNetworkLabel(card));
      const balance = this.escapeHtml(this.pagoCardBalanceText(card));
      const status = this.escapeHtml(card.display_status || card.status || '');
      const active = index === this.activeCardIndex;
      return `<button type="button" class="pago-card-chip pago-card-slide${active ? ' is-active' : ''}" role="tab" aria-selected="${active ? 'true' : 'false'}" data-pago-view="${this.escapeAttr(card.id)}">
        <span class="pago-card-slide-brand">${label}</span>
        <span class="pago-card-slide-number">•••• ${last4}</span>
        <span class="pago-card-slide-balance">${balance}</span>
        <span class="pago-card-slide-status">${status}</span>
      </button>`;
    }).join('');
    if (meta) {
      meta.textContent = this.i18nText('pago_card_position', '{n} of {total}')
        .replace('{n}', String(this.activeCardIndex + 1))
        .replace('{total}', String(cards.length));
    }
    const activeEl = list.querySelector('.is-active');
    if (activeEl) {
      const left = activeEl.offsetLeft - (list.clientWidth - activeEl.clientWidth) / 2;
      list.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
    }
  },

  renderPagoCardList() {
    const list = $('pagoCardList');
    if (!list) return;
    const empty = $('pagoCardEmpty');
    const cards = this.allCards || [];
    const panel = $('pagoCardDetailPanel');
    if (!cards.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      const sumEl = $('pagoCardSelectedSummary');
      if (sumEl) sumEl.textContent = '';
      if (this._cardsUiLoading) {
        empty?.classList.add('hidden');
        $('pagoCardSkeleton')?.classList.remove('hidden');
      } else {
        $('pagoCardSkeleton')?.classList.add('hidden');
        empty?.classList.remove('hidden');
      }
      panel?.classList.add('hidden');
      this.stopPago3dsPoll();
      this.renderPagoCardTransactions([], {
        message: this.i18nText('pago_tx_empty', 'No transactions for this card yet.'),
      });
      return;
    }
    empty?.classList.add('hidden');
    $('pagoCardSkeleton')?.classList.add('hidden');
    if (this.activeCardIndex >= cards.length) this.activeCardIndex = 0;
    this.paintPagoCardSwitcher();
    const selected = cards[this.activeCardIndex];
    if (selected) this.showPagoCardDetail(selected);
  },

  async copyPagoCard() {
    let card = this.getSelectedPagoCard();
    if (!card) return;
    if (this.usesPagoPanIframe(card) && !this.hasFullPagoPanDigits(card)) {
      this.toast(this.i18nText('pago_pan_iframe_hint', 'Copy the number from the secure frame below.'), 'info');
      return;
    }
    try {
      if (!card.card_number) card = await this.ensurePagoCardSecrets(card);
    } catch (err) {
      if (err?.code !== 'SENSITIVE_AUTH_REQUIRED') {
        this.toast(err.message || 'Could not copy card', 'error');
      }
      return;
    }
    const number = String(card?.card_number || '').replace(/\s/g, '');
    if (!number) {
      this.toast(this.i18nText('pago_wallet_need_details', 'Reveal or refresh card details before copying.'), 'error');
      return;
    }
    try {
      await this.copyToClipboard(number);
    } catch (err) {
      this.toast(err.message || 'Could not copy card', 'error');
      return;
    }
    this.copyToast(this.i18nText('pago_copy_card_done', 'Card number copied'));
  },

  pagoCardHolderName(card) {
    const fromCard = card?.card_holder_name || card?.cardholderName;
    if (fromCard && String(fromCard).trim()) return String(fromCard).trim().toUpperCase();
    const user = typeof Auth !== 'undefined' && Auth.user ? Auth.user : {};
    const fromProfile = user.name
      || [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
    if (fromProfile) return String(fromProfile).toUpperCase();
    return '—';
  },

  showPagoCardDetail(card) {
    const panel = $('pagoCardDetailPanel');
    if (!panel || !card) return;
    if (card?.id) this.upsertPagoCardInList(card);
    const nextId = String(card.id);
    const sameCard = panel.dataset.cardId === nextId && !panel.classList.contains('hidden');
    if (!sameCard) {
      this.closePagoTopupModal();
      this.closePagoWithdrawModal();
      this.closePagoTerminateModal();
      if (panel.dataset.cardId && panel.dataset.cardId !== nextId) {
        this.pagoDetailRevealed = false;
        this.pagoWalletInfo = null;
        this.pago3dsEvents = [];
        this.pago3dsKnownIds = this._pago3dsSeenByCard?.[nextId] || new Set();
        this.renderPago3dsPanel([]);
        this.closePagoTxModal();
      }
      panel.dataset.cardId = nextId;
      this.startPago3dsPoll(card.id);
      this.renderPago3dsPanel(this.pago3dsEvents || []);
      // Local webhook store first; provider scan rides the poll cadence.
      this.loadPago3dsEvents(card.id, { silent: true, refresh: false }).catch(() => {});
    }
    panel.classList.remove('hidden');

    const brand = card.brand || card.product_code || 'Pago Card';
    const network = this.resolvePagoNetwork(card);
    const plastic = $('pagoPlasticCard');
    if (plastic) {
      plastic.classList.remove('is-visa', 'is-mastercard', 'is-atm');
      plastic.classList.add('pago-plastic-reference', this.pagoNetworkClass(network));
    }
    const netEl = $('pagoPlasticNetwork');
    if (netEl) {
      const netClass = this.pagoNetworkClass(network);
      netEl.className = `pago-plastic-visa-corner visa-wordmark ${netClass}`;
      if (netClass === 'is-visa') netEl.textContent = 'VISA';
      else if (netClass === 'is-mastercard') netEl.textContent = '';
      else netEl.textContent = network ? String(network).toUpperCase() : 'VISA';
    }
    const summary = $('pagoCardSelectedSummary');
    const manyCards = Array.isArray(this.allCards) && this.allCards.length > 1;
    if (summary) {
      summary.textContent = manyCards ? '' : `${brand} · •••• ${card.last4 || '????'}`;
    }
    if ($('pagoPlasticHolder')) {
      $('pagoPlasticHolder').textContent = this.pagoCardHolderName(card);
    }

    const statusEl = $('pagoCardDetailStatus');
    if (statusEl) {
      const statusKey = String(card.status || '').toLowerCase();
      statusEl.textContent = card.display_status || card.status || '—';
      statusEl.className = `pago-status-pill${statusKey ? ` is-${statusKey}` : ''}`;
    }

    if ($('pagoCardDetailBalance')) {
      $('pagoCardDetailBalance').textContent = this.pagoCardBalanceText(card);
    }
    const feeNote = $('pagoMonthlyFeeNote');
    if (feeNote) {
      const fee = Number(card.monthly_fee_usd);
      if (Number.isFinite(fee) && fee > 0) {
        feeNote.textContent = this.i18nText(
          'pago_monthly_fee_note',
          `Monthly fee $${fee.toFixed(2)}, taken from this card's balance.`
        );
        feeNote.classList.remove('hidden');
      } else {
        feeNote.textContent = '';
        feeNote.classList.add('hidden');
      }
    }
    const feeAlert = $('pagoCardStatusAlert');
    if (feeAlert) {
      const alertMsg = this.cardStatusAlertMessage(card);
      const showFeeAlert = card.freeze_reason === 'monthly_fee' && alertMsg;
      feeAlert.textContent = showFeeAlert ? alertMsg : '';
      feeAlert.classList.toggle('hidden', !showFeeAlert);
    }

    this.renderPagoPanIframe(card);
    const iframeMode = this.usesPagoPanIframe(card);
    const revealed = Boolean(this.pagoDetailRevealed);
    const hasFullPan = this.hasFullPagoPanDigits(card);
    if (iframeMode) {
      if ($('pagoCardDetailNumber')) $('pagoCardDetailNumber').textContent = this.maskPagoNumber(card);
      if ($('pagoCardDetailExpiry')) $('pagoCardDetailExpiry').textContent = '••/••';
      if ($('pagoCardDetailCvv')) $('pagoCardDetailCvv').textContent = '•••';
    } else if ($('pagoCardDetailNumber')) {
      $('pagoCardDetailNumber').textContent = revealed && hasFullPan
        ? this.formatCardNumber(card.card_number)
        : this.maskPagoNumber(card);
      if ($('pagoCardDetailExpiry')) {
        $('pagoCardDetailExpiry').textContent = revealed
          ? (card.exp_date || '—')
          : (card.exp_date ? '••/••' : '—');
      }
      if ($('pagoCardDetailCvv')) {
        $('pagoCardDetailCvv').textContent = revealed
          ? (card.cvv || '—')
          : '•••';
      }
    }

    const revealBtn = $('pagoCardRevealBtn');
    if (revealBtn) {
      const showLabel = typeof t === 'function' ? t('pago_show_details') : 'Show number & CVV';
      const hideLabel = typeof t === 'function' ? t('pago_hide_details') : 'Hide number & CVV';
      revealBtn.setAttribute('aria-label', revealed ? hideLabel : showLabel);
      revealBtn.setAttribute('aria-pressed', revealed ? 'true' : 'false');
    }
    this.updatePagoWalletUi(card);
    this.updatePagoCardLifecycleUi(card);
  },

  pagoCardBalanceUsd(card) {
    const raw = card?.balance_usd ?? card?.balance_display_usd;
    const amount = Number(raw);
    return Number.isFinite(amount) ? amount : null;
  },

  updatePagoCardLifecycleUi(card) {
    const status = String(card?.status || '').toLowerCase();
    const terminated = status === 'terminated';
    const frozen = status === 'frozen';
    const monthlyFeeFrozen = frozen && card?.freeze_reason === 'monthly_fee';
    const active = !status || status === 'active';
    const topupBtn = $('pagoCardTopupOpenBtn');
    const withdrawBtn = $('pagoCardWithdrawOpenBtn');
    const blockBtn = $('pagoCardBlockBtn');
    const unblockBtn = $('pagoCardUnblockBtn');
    const terminateBtn = $('pagoCardTerminateOpenBtn');
    if (topupBtn) topupBtn.classList.toggle('hidden', terminated || (!active && !monthlyFeeFrozen));
    if (withdrawBtn) withdrawBtn.classList.toggle('hidden', !active || terminated);
    if (blockBtn) blockBtn.classList.toggle('hidden', !active || terminated);
    if (unblockBtn) unblockBtn.classList.toggle('hidden', !frozen || terminated || monthlyFeeFrozen);
    if (terminateBtn) terminateBtn.classList.toggle('hidden', terminated);
  },

  setPagoWithdrawError(message) {
    const errEl = $('pagoWithdrawError');
    if (!errEl) return;
    const text = String(message || '').trim();
    errEl.textContent = text;
    errEl.classList.toggle('hidden', !text);
  },

  updatePagoWithdrawPreview() {
    const card = this.getSelectedPagoCard();
    const balance = this.pagoCardBalanceUsd(card);
    const minRemain = 5;
    const amountRaw = $('pagoWithdrawAmount')?.value;
    const amount = Number(amountRaw);
    const maxWithdraw = balance != null ? Math.max(0, Math.trunc((balance - minRemain) * 100) / 100) : null;
    const hint = $('pagoWithdrawMaxHint');
    if (hint) {
      hint.textContent = maxWithdraw != null && maxWithdraw > 0
        ? `${this.i18nText('pago_withdraw_max', 'Maximum withdraw')}: $${maxWithdraw.toFixed(2)} (${this.i18nText('pago_withdraw_min_remain', 'At least $5 must remain on the card')})`
        : (balance != null && balance <= minRemain
          ? this.i18nText('pago_withdraw_min_remain', 'At least $5 must remain on the card')
          : '—');
    }
    const set = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    const valid = Number.isFinite(amount) && amount > 0 && balance != null;
    const remaining = valid ? Math.trunc((balance - amount) * 100) / 100 : null;
    const ok = valid && remaining != null && remaining + 1e-9 >= minRemain && amount <= balance + 1e-9;
    set('pagoWithdrawFromCard', valid ? `$${amount.toFixed(2)}` : '—');
    set('pagoWithdrawToWallet', ok ? `$${amount.toFixed(2)} USDT` : '—');
    set('pagoWithdrawRemaining', ok ? `$${remaining.toFixed(2)}` : '—');
    const submit = $('pagoCardWithdrawSubmit');
    if (submit && submit.dataset.busy !== '1') {
      submit.disabled = !ok;
    }
    if (valid && !ok) {
      this.setPagoWithdrawError(this.i18nText('pago_withdraw_min_remain', 'At least $5 must remain on the card'));
    } else if (submit?.dataset.busy !== '1') {
      this.setPagoWithdrawError('');
    }
  },

  openPagoWithdrawModal() {
    const card = this.getSelectedPagoCard();
    if (!card) {
      this.toast(this.i18nText('pago_wallet_need_details', 'Choose a card first'), 'error');
      return;
    }
    const status = String(card.status || '').toLowerCase();
    if (status && status !== 'active') {
      this.toast(this.i18nText('pago_withdraw_inactive', 'Only active cards can withdraw balance'), 'error');
      return;
    }
    const line = $('pagoWithdrawCardLine');
    if (line) {
      const last4 = card.last4 || '••••';
      line.textContent = `•••• ${last4} · ${this.pagoCardBalanceText(card)}`;
    }
    if ($('pagoWithdrawAmount')) $('pagoWithdrawAmount').value = '';
    const submit = $('pagoCardWithdrawSubmit');
    if (submit) {
      submit.disabled = true;
      delete submit.dataset.busy;
    }
    this.setPagoWithdrawError('');
    this.updatePagoWithdrawPreview();
    $('pagoWithdrawModal')?.classList.remove('hidden');
    $('pagoWithdrawAmount')?.focus();
  },

  closePagoWithdrawModal() {
    $('pagoWithdrawModal')?.classList.add('hidden');
    const submit = $('pagoCardWithdrawSubmit');
    if (submit) {
      submit.disabled = false;
      delete submit.dataset.busy;
    }
  },

  async submitPagoCardWithdraw(e) {
    e.preventDefault();
    const panel = $('pagoCardDetailPanel');
    const cardId = panel?.dataset.cardId;
    const amount = $('pagoWithdrawAmount')?.value;
    if (!cardId) {
      this.toast(this.i18nText('pago_wallet_need_details', 'Choose a card first'), 'error');
      return;
    }
    const btn = $('pagoCardWithdrawSubmit');
    if (btn) {
      btn.disabled = true;
      btn.dataset.busy = '1';
    }
    this.setPagoWithdrawError('');
    try {
      const data = await Auth.api('POST', `/api/user/cards/${cardId}/withdraw`, {
        amount_usd: amount,
      }, { sensitive: true });
      this.toast(data.message || this.i18nText('pago_withdraw_done', 'Withdraw complete'), 'ok');
      if ($('pagoWithdrawAmount')) $('pagoWithdrawAmount').value = '';
      this.closePagoWithdrawModal();
      const card = await this.refreshCardsAfterMutation(data, { selectCardId: cardId });
      if (card) this.showPagoCardDetail(card);
      this.loadWallet({ force: true }).catch(() => {});
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      const message = err.message || 'Withdraw failed';
      this.setPagoWithdrawError(message);
      this.toast(message, 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        delete btn.dataset.busy;
      }
      this.updatePagoWithdrawPreview();
    }
  },

  setPagoLifecycleBusy(btn, on) {
    if (!btn) return;
    btn.disabled = Boolean(on);
    btn.setAttribute('aria-busy', on ? 'true' : 'false');
  },

  async submitPagoCardBlock() {
    const card = this.getSelectedPagoCard();
    const cardId = card?.id || $('pagoCardDetailPanel')?.dataset.cardId;
    if (!cardId) return;
    const btn = $('pagoCardBlockBtn');
    this.setPagoLifecycleBusy(btn, true);
    try {
      const data = await Auth.api('POST', `/api/user/cards/${cardId}/block`, {}, { sensitive: true });
      this.toast(data.message || this.i18nText('pago_block_done', 'Card blocked'), 'ok');
      const updated = await this.refreshCardsAfterMutation(data, { selectCardId: cardId });
      if (updated) this.showPagoCardDetail(updated);
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      else this.toast(err.message || 'Could not block card', 'error');
    } finally {
      this.setPagoLifecycleBusy(btn, false);
    }
  },

  async submitPagoCardUnblock() {
    const card = this.getSelectedPagoCard();
    const cardId = card?.id || $('pagoCardDetailPanel')?.dataset.cardId;
    if (!cardId) return;
    const btn = $('pagoCardUnblockBtn');
    this.setPagoLifecycleBusy(btn, true);
    try {
      const data = await Auth.api('POST', `/api/user/cards/${cardId}/unblock`, {}, {
        sensitive: true,
        timeoutMs: 30000,
      });
      this.toast(data.message || this.i18nText('pago_unblock_done', 'Card unblocked'), 'ok');
      let updated = await this.refreshCardsAfterMutation(data, { selectCardId: cardId });
      if (updated && !this.hasUsablePagoWalletSecrets(updated)) {
        try {
          updated = await this.ensurePagoCardSecrets(updated, { forcePanRefresh: true });
        } catch (refreshErr) {
          if (refreshErr?.code === 'SENSITIVE_AUTH_REQUIRED') {
            this.queueSensitiveAction(async () => {
              const latest = this.getSelectedPagoCard();
              if (!latest?.id) return;
              const full = await this.ensurePagoCardSecrets(latest, { forcePanRefresh: true });
              this.pagoDetailRevealed = this.hasUsablePagoWalletSecrets(full);
              this.showPagoCardDetail(full);
            });
            this.openPinUnlockModal();
          } else {
            console.warn('[Dashboard] post-unblock secret refresh:', refreshErr?.code || refreshErr?.message);
          }
        }
      }
      if (updated) {
        if (this.hasUsablePagoWalletSecrets(updated)) this.pagoDetailRevealed = true;
        this.showPagoCardDetail(updated);
      }
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
        this.queueSensitiveAction(() => this.submitPagoCardUnblock());
        this.openPinUnlockModal();
      } else {
        this.toast(
          this.cardTimeoutMessage(err) || err.message || 'Could not unblock card',
          'error'
        );
      }
    } finally {
      this.setPagoLifecycleBusy(btn, false);
    }
  },

  openPagoTerminateModal() {
    const card = this.getSelectedPagoCard();
    if (!card) {
      this.toast(this.i18nText('pago_wallet_need_details', 'Choose a card first'), 'error');
      return;
    }
    const status = String(card.status || '').toLowerCase();
    if (status === 'terminated') return;
    const balance = this.pagoCardBalanceUsd(card);
    const warn = $('pagoTerminateBalanceWarn');
    if (warn) {
      warn.classList.toggle('hidden', !(balance != null && balance > 5));
    }
    $('pagoTerminateError')?.classList.add('hidden');
    if ($('pagoTerminateError')) $('pagoTerminateError').textContent = '';
    const confirmBtn = $('pagoTerminateConfirm');
    if (confirmBtn) {
      confirmBtn.disabled = false;
      delete confirmBtn.dataset.busy;
    }
    $('pagoTerminateModal')?.classList.remove('hidden');
  },

  closePagoTerminateModal() {
    $('pagoTerminateModal')?.classList.add('hidden');
    const confirmBtn = $('pagoTerminateConfirm');
    if (confirmBtn) {
      confirmBtn.disabled = false;
      delete confirmBtn.dataset.busy;
    }
  },

  async confirmPagoTerminate() {
    const cardId = $('pagoCardDetailPanel')?.dataset.cardId;
    if (!cardId) return;
    const btn = $('pagoTerminateConfirm');
    if (btn) {
      btn.disabled = true;
      btn.dataset.busy = '1';
    }
    const errEl = $('pagoTerminateError');
    try {
      const data = await Auth.api('POST', `/api/user/cards/${cardId}/terminate`, {}, { sensitive: true });
      this.toast(data.message || this.i18nText('pago_terminate_done', 'Card terminated'), 'ok');
      this.closePagoTerminateModal();
      const updated = await this.refreshCardsAfterMutation(data, { selectCardId: cardId });
      if (updated) this.showPagoCardDetail(updated);
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      else {
        const message = err.message || 'Terminate failed';
        if (errEl) {
          errEl.textContent = message;
          errEl.classList.remove('hidden');
        }
        this.toast(message, 'error');
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        delete btn.dataset.busy;
      }
    }
  },

  cardTimeoutMessage(err) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '').toLowerCase();
    if (
      code === 'REQUEST_TIMEOUT'
      || code === 'PAGO_TIMEOUT'
      || code === 'CARD_REQUEST_TIMEOUT'
      || code === 'INVALID_SERVER_RESPONSE'
      || code === 'CARD_READ_TIMEOUT'
      || Number(err?.status) === 504
      || /invalid server response/i.test(msg)
    ) {
      return this.i18nText('pago_timeout', 'Card service timed out. Please try again.');
    }
    if (
      code === 'PAGO_CARD_RETRIEVE_FAILED'
      || /unable to retrieve card/i.test(msg)
    ) {
      return this.i18nText(
        'pago_retrieve_error',
        'Card details are temporarily unavailable. Tap the eye icon to try again.'
      );
    }
    if (
      code === 'PAGO_NETWORK'
      || code === 'NETWORK_ERROR'
      || code === 'PAGO_BAD_RESPONSE'
      || code === 'PAGO_PROXY_UNAUTHORIZED'
      || Number(err?.status) === 502
      || Number(err?.status) === 503
    ) {
      return this.i18nText(
        'pago_network_error',
        'Could not reach Pagocards. Check your connection and tap the eye icon to try again.'
      );
    }
    if (
      /fetch failed|failed to fetch|networkerror|non-json|bad gateway|gateway timeout/.test(msg)
    ) {
      return this.i18nText(
        'pago_network_error',
        'Could not reach Pagocards. Check your connection and tap the eye icon to try again.'
      );
    }
    return '';
  },

  async openPagoCardDetail(cardId, fallback) {
    const requestId = String(cardId);
    this._pagoDetailRequestId = requestId;
    const local = (this.allCards || []).find((card) => String(card.id) === String(cardId)) || fallback;
    this.pagoDetailRevealed = false;
    this.pagoWalletInfo = null;
    if (local) this.showPagoCardDetail(local);
    try {
      this.invalidateFetch('cards');
      const data = await Auth.api('GET', `/api/user/cards/${cardId}`, null, {
        sensitive: true,
        timeoutMs: 24000,
        force: true,
      });
      if (this._pagoDetailRequestId !== requestId) return null;
      const card = this.applyCardsPayload(data, { selectCardId: cardId })
        || data.card
        || (data.cards || []).find((item) => String(item.id) === String(cardId));
      if (this._pagoDetailRequestId !== requestId) return null;
      if (data.timed_out) {
        this.toast(this.i18nText('pago_timeout', 'Card service timed out. Please try again.'), 'error');
      } else if (data.provider_unavailable) {
        this.toast(this.i18nText(
          'pago_network_error',
          'Could not reach Pagocards. Check your connection and tap the eye icon to try again.'
        ), 'error');
      }
      if (card) {
        this.showPagoCardDetail(card);
        this.loadPagoWalletInfo(card).then(() => {
          if (this._pagoDetailRequestId !== requestId) return;
          this.updatePagoWalletUi(card);
        }).catch(() => {});
      }
      return card;
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      else if (this.cardReadShouldRecover(err)) {
        if (local) this.showPagoCardDetail(local);
        this.toast(
          this.cardTimeoutMessage(err)
            || this.i18nText('pago_timeout', 'Card service timed out. Please try again.'),
          'error'
        );
        return local || null;
      } else {
        this.toast(this.cardTimeoutMessage(err) || err.message || 'Could not refresh card details', 'error');
      }
    }
  },

  cardReadShouldRecover(err) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    return (
      this.cardIssueNeedsReconcile(err)
      || code === 'REQUEST_TIMEOUT'
      || code === 'NETWORK_ERROR'
      || code === 'CARD_READ_TIMEOUT'
      || /invalid server response/i.test(msg)
    );
  },

  cardIssueNeedsReconcile(err) {
    const status = Number(err?.status) || 0;
    const code = String(err?.code || '');
    const msg = String(err?.message || '');
    return (
      status === 502
      || status === 503
      || status === 504
      || code === 'CARD_REQUEST_TIMEOUT'
      || code === 'PAGO_TIMEOUT'
      || code === 'REQUEST_TIMEOUT'
      || code === 'INVALID_SERVER_RESPONSE'
      || code === 'PAGO_CARD_SAVE_FAILED'
      || /invalid server response/i.test(msg)
    );
  },

  /**
   * Reconcile orphaned Pago cards. Prefer background mode so login never waits
   * on the provider; a follow-up local GET refreshes the UI when imports land.
   */
  async syncPagoCardsFromProvider({
    pagoCardId = null,
    silent = true,
    background = true,
    recover = false,
  } = {}) {
    if (!Auth.isLoggedIn() || Auth.needsPinUnlock()) return null;
    if (this._cardSyncInflight && !pagoCardId) {
      return this._cardSyncInflight;
    }
    const run = (async () => {
      try {
        const body = pagoCardId
          ? { pago_card_id: pagoCardId, recover: true }
          : (background && !recover ? { background: true } : { recover: true });
        const data = await Auth.api('POST', '/api/user/cards/sync', body, {
          sensitive: true,
          // Background ack is fast. Recovery waits for the provider import.
          timeoutMs: background && !pagoCardId && !recover ? 20000 : 25000,
          force: true,
          skipDedupe: true,
        });
        if (Array.isArray(data.cards)) {
          this.applyCardsPayload(data, {
            selectCardId: data.card?.id || null,
            markFresh: true,
          });
        }
        // Deferred/background sync: refresh local list shortly after Pago finishes.
        if ((data.deferred || data.timed_out) && !pagoCardId) {
          clearTimeout(this._cardSyncRefreshTimer);
          this._cardSyncRefreshTimer = setTimeout(() => {
            if (!Auth.isLoggedIn() || Auth.needsPinUnlock()) return;
            this.loadAllCards({
              preserveSelection: true,
              silent: true,
              forceRefresh: true,
              reconcilePago: false,
            }).catch(() => {});
          }, 4000);
        }
        if (!silent && data.timed_out && !data.deferred) {
          this.toast(this.i18nText('pago_timeout', 'Card service timed out. Please try again.'), 'error');
        } else if (!silent && data.message && !data.deferred) {
          this.toast(data.message, 'ok');
        }
        return data;
      } catch (err) {
        if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
          if (!silent) this.openPinUnlockModal();
          return null;
        }
        console.warn('[Dashboard] pago sync failed:', err.message);
        if (!silent) {
          this.toast(this.cardTimeoutMessage(err) || err.message || 'Could not sync cards from Pago', 'error');
        }
        return null;
      }
    })();
    if (!pagoCardId) {
      this._cardSyncInflight = run.finally(() => {
        if (this._cardSyncInflight === run) this._cardSyncInflight = null;
      });
      return this._cardSyncInflight;
    }
    return run;
  },

  quotePagoIssue(initialRaw) {
    const pricing = this.pagoIssuePricing || {
      card_issuance_fee_usd: 5,
      card_processing_fee_usd: 1.5,
      card_funding_fee_percent: 0,
    };
    const round = (value) => Math.round(Number(value) * 100) / 100;
    const nonNeg = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? round(n) : fallback;
    };
    const issuance = nonNeg(pricing.card_issuance_fee_usd, 5);
    const processing = nonNeg(pricing.card_processing_fee_usd, 1.5);
    const raw = String(initialRaw ?? '').trim();
    let load = 0;
    if (raw) {
      const value = Number(raw);
      if (Number.isFinite(value) && value > 0) load = Math.trunc(value * 100) / 100;
    }
    const percent = nonNeg(pricing.card_funding_fee_percent, 0);
    const funding = percent > 0 ? round((load * percent) / 100) : 0;
    return {
      issuance,
      processing,
      funding,
      load,
      total: round(issuance + processing + funding + load),
    };
  },

  async ensurePagoIssuePricing() {
    if (this.pagoIssuePricing) return this.pagoIssuePricing;
    const data = await Auth.api('GET', '/api/user/cards/issue-pricing', null, { sensitive: true });
    const num = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    this.pagoIssuePricing = {
      card_issuance_fee_usd: num(data.card_issuance_fee_usd, 5),
      card_processing_fee_usd: num(data.card_processing_fee_usd, 1.5),
      card_funding_fee_percent: num(data.card_funding_fee_percent, 0),
    };
    return this.pagoIssuePricing;
  },

  updatePagoIssueSummary() {
    if (!$('pagoIssueSummary')) return null;
    const quote = this.quotePagoIssue($('pagoCardInitialLoad')?.value);
    const money = (amount) => `$${Number(amount).toFixed(2)}`;
    const set = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    set('pagoIssueFee', money(quote.issuance));
    set('pagoIssueProcessing', money(quote.processing));
    set('pagoIssueFunding', money(quote.funding));
    set('pagoIssueLoad', money(quote.load));
    set('pagoIssueTotal', money(quote.total));
    $('pagoIssueFundingRow')?.classList.toggle('hidden', !(quote.funding > 0));
    const wallet = Number(this.walletUsdt);
    const known = Number.isFinite(wallet);
    set('pagoIssueWallet', known ? `${wallet.toFixed(2)} USDT` : '—');
    const short = known && wallet + 1e-9 < quote.total;
    const warn = $('pagoIssueBalanceWarning');
    if (warn) {
      warn.textContent = this.i18nText('pago_issue_insufficient', 'Insufficient balance');
      warn.classList.toggle('hidden', !short);
    }
    const btn = $('pagoCardRequestSubmit');
    const requestBusy = Boolean(
      this._pagoCardRequestGuard?.busy
      || btn?.classList.contains('is-busy')
      || btn?.dataset.busy === '1',
    );
    if (btn && !requestBusy) btn.disabled = short;
    return { ...quote, short };
  },

  async refreshPagoIssueSummary() {
    try {
      const tasks = [this.ensurePagoIssuePricing()];
      if (this.walletUsdt == null) tasks.push(this.loadWallet({ force: false }));
      await Promise.all(tasks);
    } catch (_) { /* summary still shows the default issuing fee */ }
    this.updatePagoIssueSummary();
  },

  async submitPagoCardRequest(e) {
    e.preventDefault();
    const preview = this.updatePagoIssueSummary();
    if (preview?.short) return;

    // Honeypot — real users never see/fill this field.
    const honeypot = $('pagoCardWebsite')?.value?.trim();
    if (honeypot) {
      this.toast(this.i18nText('pago_request_rejected', 'Request rejected'), 'error');
      return;
    }

    const confirmMsg = this.i18nText(
      'pago_request_confirm',
      'Issue a virtual card now? Fees will be deducted from your USDT wallet.'
    );
    if (!window.confirm(confirmMsg)) return;

    const guard = this._pagoCardRequestGuard
      || (this._pagoCardRequestGuard = this._createPagoCardRequestGuard());
    if (!guard.tryStart()) return;

    const btn = $('pagoCardRequestSubmit');
    const form = $('pagoCardRequestForm');
    const creatingLabel = this.i18nText('pago_request_creating', 'Creating…');
    if (btn) btn.dataset.busy = '1';
    this.setSubmitBusy(btn, true, { loadingLabel: creatingLabel });
    if (form) form.setAttribute('aria-busy', 'true');

    try {
      const challenge = await Auth.api('POST', '/api/user/cards/request/challenge', {
        client_intent: 'issue_virtual_card',
      }, { sensitive: true, timeoutMs: 15000 });
      const confirmToken = challenge?.confirm_token;
      const confirmAck = challenge?.confirm_ack;
      if (!confirmToken || !confirmAck) {
        throw Object.assign(new Error('Card confirmation failed'), {
          code: 'CARD_ISSUE_CONFIRM_INVALID',
        });
      }

      const initial = $('pagoCardInitialLoad')?.value.trim();
      const data = await Auth.api('POST', '/api/user/cards/request', {
        product_code: 'us_404_visa_bin',
        first_name: $('pagoCardFirstName')?.value.trim(),
        last_name: $('pagoCardLastName')?.value.trim(),
        email: $('pagoCardEmail')?.value.trim(),
        initial_load: initial || undefined,
        client_intent: 'issue_virtual_card',
        confirm_token: confirmToken,
        confirm_ack: confirmAck,
        website: '',
      }, { sensitive: true, timeoutMs: 26000 });
      if (data?.timed_out || data?.reconcile) {
        throw Object.assign(new Error(data.error || 'Card creation timed out'), {
          code: data.code || 'CARD_REQUEST_TIMEOUT',
          response: data,
        });
      }
      const successMsg = data.message
        || this.i18nText('card_issued_ok', 'Your virtual card is ready.');
      this.toast(successMsg, 'ok');
      if ($('pagoCardInitialLoad')) $('pagoCardInitialLoad').value = '';
      const selectId = data.card?.id ?? null;
      const card = await this.refreshCardsAfterMutation(data, { selectCardId: selectId });
      if (card) {
        this.showPagoCardDetail(card);
        $('pagoCardStage')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      if (err.code === 'ACCOUNT_BLOCKED') {
        this.toast(
          this.i18nText('account_blocked', 'Your account has been suspended. Contact support.'),
          'error'
        );
      }
      if (
        err.code === 'CARD_ISSUE_DAILY_LIMIT'
        || err.code === 'CARD_ISSUE_COOLDOWN'
        || err.code === 'CARD_ISSUE_USER_RATE_LIMITED'
      ) {
        this.toast(
          err.message
            || this.i18nText(
              'pago_request_daily_limit',
              'Daily card limit reached. You can only issue 1 card per day.'
            ),
          'error'
        );
      }
      if (err.code === 'INSUFFICIENT_USDT_BALANCE') {
        const warn = $('pagoIssueBalanceWarning');
        if (warn) {
          warn.textContent = this.i18nText('pago_issue_insufficient', 'Insufficient balance');
          warn.classList.remove('hidden');
        }
      }
      const orphanId = err.response?.pago_card_id || err.pago_card_id;
      if (this.cardIssueNeedsReconcile(err)) {
        const beforeIds = new Set((this.allCards || []).map((item) => String(item.id)));
        this.toast(
          this.i18nText(
            'pago_issue_recovering',
            'Card service was slow. Checking whether your card was issued…'
          ),
          'ok'
        );
        const synced = await this.syncPagoCardsFromProvider({
          pagoCardId: orphanId || null,
          silent: true,
          background: false,
          recover: true,
        });
        await this.loadAllCards({
          forceRefresh: true,
          silent: true,
          preserveSelection: true,
        }).catch(() => {});
        const card = (this.allCards || []).find((item) => !beforeIds.has(String(item.id)))
          || (orphanId
            ? (this.allCards || []).find((item) => item.pago_card_id === orphanId)
            : null)
          || synced?.card
          || null;
        if (card) {
          this.showPagoCardDetail(card);
          this.toast(this.i18nText('card_issued_ok', 'Your virtual card is ready.'), 'ok');
          $('pagoCardStage')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          return;
        }
      }
      this.toast(this.cardTimeoutMessage(err) || err.message || 'Card request failed', 'error');
    } finally {
      guard.end();
      if (btn) delete btn.dataset.busy;
      this.setSubmitBusy(btn, false);
      form?.removeAttribute('aria-busy');
      await this.loadWallet({ force: true }).catch(() => {});
      this.updatePagoIssueSummary();
    }
  },

  markPagoTopupQuick(value) {
    const current = String(value ?? '');
    $('pagoCardTopupForm')?.querySelectorAll('[data-pago-topup-quick]').forEach((btn) => {
      btn.classList.toggle('is-selected', btn.dataset.pagoTopupQuick === current);
    });
  },

  setPagoTopupError(message) {
    const errEl = $('pagoTopupError');
    if (!errEl) return;
    errEl.textContent = message || '';
    errEl.classList.toggle('hidden', !message);
  },

  previewPagoTopupAmount(amountUsdt) {
    const pricing = this.pagoTopupPricing || this.cardPricing;
    return this.calculateReloadPreviewUsdtClient.call({ cardPricing: pricing }, amountUsdt);
  },

  async ensurePagoTopupPricing() {
    if (this.pagoTopupPricing) return this.pagoTopupPricing;
    const data = await Auth.api('GET', '/api/user/cards/topup-pricing', null, { sensitive: true });
    const num = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    };
    this.pagoTopupPricing = {
      card_reload_fee_percent: num(data.card_reload_fee_percent, 0),
      card_reload_fee_usd: num(data.card_reload_fee_usd, 0),
      card_reload_fee_minimum_usd: num(data.card_reload_fee_minimum_usd, 0),
      minimum_usdt_reload: num(data.minimum_usdt_reload, 5),
    };
    return this.pagoTopupPricing;
  },

  updatePagoTopupPreview() {
    const preview = this.previewPagoTopupAmount($('pagoTopupAmount')?.value);
    const wallet = Number(this.walletUsdt);
    const set = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    set('pagoTopupWallet', Number.isFinite(wallet) ? this.formatUsdt(wallet) : '—');
    set('pagoTopupToCard', preview ? `$${preview.top_up_usd.toFixed(2)}` : '—');
    set('pagoTopupFee', preview ? `$${preview.reload_fee_usd.toFixed(2)}` : '—');
    set('pagoTopupTotal', preview ? `$${preview.total_wallet_usd.toFixed(2)} USDT` : '—');
    const submit = $('pagoCardTopupSubmit');
    if (submit && submit.dataset.busy !== '1') {
      submit.disabled = Boolean(preview?.below_min);
    }
    if (preview?.below_min) {
      const min = Number(preview.min_usdt || 5).toFixed(2);
      this.setPagoTopupError(`Minimum top-up is $${min}.`);
    } else if (!submit || submit.dataset.busy !== '1') {
      this.setPagoTopupError('');
    }
  },

  openPagoTopupModal() {
    const card = this.getSelectedPagoCard();
    if (!card) {
      this.toast(this.i18nText('pago_wallet_need_details', 'Choose a card first'), 'error');
      return;
    }
    const status = String(card.status || '').toLowerCase();
    if (status && status !== 'active') {
      this.toast(this.i18nText('pago_topup_inactive', 'Only active cards can be topped up'), 'error');
      return;
    }
    const line = $('pagoTopupCardLine');
    if (line) {
      const last4 = card.last4 || '••••';
      line.textContent = `•••• ${last4} · ${this.pagoCardBalanceText(card)}`;
    }
    if ($('pagoTopupAmount')) $('pagoTopupAmount').value = '';
    this.markPagoTopupQuick('');
    const submit = $('pagoCardTopupSubmit');
    if (submit) {
      submit.disabled = false;
      delete submit.dataset.busy;
    }
    this.setPagoTopupError('');
    this.updatePagoTopupPreview();
    $('pagoTopupModal')?.classList.remove('hidden');
    $('pagoTopupAmount')?.focus();
    if (this.walletUsdt == null) {
      this.loadWallet().then(() => this.updatePagoTopupPreview()).catch(() => {});
    }
    this.ensurePagoTopupPricing().then(() => this.updatePagoTopupPreview()).catch(() => {});
  },

  closePagoTopupModal() {
    $('pagoTopupModal')?.classList.add('hidden');
    const submit = $('pagoCardTopupSubmit');
    if (submit) {
      submit.disabled = false;
      delete submit.dataset.busy;
    }
  },

  async submitPagoCardTopup(e) {
    e.preventDefault();
    const panel = $('pagoCardDetailPanel');
    const cardId = panel?.dataset.cardId;
    const amount = $('pagoTopupAmount')?.value;
    if (!cardId) {
      this.toast(this.i18nText('pago_wallet_need_details', 'Choose a card first'), 'error');
      return;
    }
    const btn = $('pagoCardTopupSubmit');
    if (btn) {
      btn.disabled = true;
      btn.dataset.busy = '1';
    }
    this.setPagoTopupError('');
    try {
      const data = await Auth.api('POST', `/api/user/cards/${cardId}/topup`, {
        amount_usdt: amount,
      }, { sensitive: true });
      this.toast(data.message || 'Card topped up.', 'ok');
      if ($('pagoTopupAmount')) $('pagoTopupAmount').value = '';
      this.closePagoTopupModal();
      const card = await this.refreshCardsAfterMutation(data, { selectCardId: cardId });
      if (card) this.showPagoCardDetail(card);
      this.loadWallet({ force: true }).catch(() => {});
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') this.openPinUnlockModal();
      if (err.code === 'INSUFFICIENT_USDT_BALANCE') {
        this.toast(err.message, 'error');
        this.closePagoTopupModal();
        this.openUsdtTopUpModal();
        return;
      }
      const message = err.message || 'Top-up failed';
      this.setPagoTopupError(message);
      this.toast(message, 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        delete btn.dataset.busy;
      }
    }
  },

  async loadAllCards({
    preserveSelection = false,
    silent = false,
    forceRefresh = false,
    reconcilePago = false,
  } = {}) {
    if (!Auth.isLoggedIn()) return;

    if (Auth.needsPinUnlock()) {
      if (!this.allCards.length) this.applyCachedCardsIfAvailable();
      if (!silent) this.openPinUnlockModal();
      return;
    }

    // Honor cards TTL for silent/background refreshes (including empty lists).
    if (!forceRefresh && !reconcilePago && this._isFresh('cards')) {
      return;
    }

    const shouldReconcile = Boolean(
      reconcilePago || (!this.allCards.length && forceRefresh)
    );

    // Never drop refreshes while a request is in flight — queue and replay
    if (this._cardsLoading) {
      const queued = this._cardsLoadQueued || {
        preserveSelection: false,
        silent: true,
        forceRefresh: false,
        reconcilePago: false,
      };
      this._cardsLoadQueued = {
        preserveSelection: queued.preserveSelection || preserveSelection,
        silent: queued.silent && silent,
        forceRefresh: queued.forceRefresh || forceRefresh,
        reconcilePago: queued.reconcilePago || reconcilePago || shouldReconcile,
      };
      return;
    }

    this._cardsLoading = true;
    const epochAtStart = this._cardsEpoch || 0;

    if (!forceRefresh && !this.allCards.length) {
      this.applyCachedCardsIfAvailable();
    }

    try {
      const prevCards = this.allCards || [];
      const prevSignature = this.cardsSignature(prevCards);
      const prevCardId = preserveSelection && prevCards[this.activeCardIndex]
        ? prevCards[this.activeCardIndex].id
        : null;

      let data;
      try {
        // Local Turso list only — never await Pago before paint (login 408 fix).
        data = await Auth.api('GET', '/api/user/cards', null, {
          sensitive: true,
          timeoutMs: 20000,
          force: Boolean(forceRefresh),
          skipDedupe: Boolean(forceRefresh),
        });
      } catch (err) {
        // Back-compat: older servers returned 404 for empty card lists
        if (err.status === 404 && Array.isArray(err.response?.cards)) {
          data = { cards: err.response.cards, active_index: err.response.active_index || 0 };
        } else if (this.cardReadShouldRecover(err)) {
          // Gateway HTML 504 and provider timeouts must not wipe My Cards.
          const hadCache = this.applyCachedCardsIfAvailable();
          console.warn('[Dashboard] cards GET recovered:', err.code || err.message);
          this.syncPagoCardsFromProvider({ silent: true, background: true }).catch(() => {});
          if (!silent && !hadCache) {
            showOutput(
              'viewCardOutput',
              this.cardTimeoutMessage(err) || 'Showing saved cards.',
              true
            );
          }
          return;
        } else {
          throw err;
        }
      }

      if (data?.keep_cache) {
        this.applyCachedCardsIfAvailable();
        this.syncPagoCardsFromProvider({ silent: true, background: true }).catch(() => {});
        return;
      }

      // A create/top-up/remove landed while this GET was in flight — discard stale list.
      if ((this._cardsEpoch || 0) > epochAtStart) {
        return;
      }

      const newCards = this.filterVisibleCards(data.cards || []);
      const nextSignature = this.cardsSignature(newCards);
      const unchanged = prevSignature === nextSignature && prevCards.length === newCards.length;

      newCards.forEach((c) => {
        const prev = prevCards.find((p) => p.id === c.id);
        if (prev && this.isCardPending(prev) && this.isCardActive(c)) {
          console.log('[Dashboard] Card approved — id=', c.id, 'now active');
          // Always notify — silent polls must still surface approval
          this.toast(`Your card •••• ${c.last4 || '????'} is now active!`, 'ok');
          this.log(`Card ending •••• ${c.last4 || '????'} is now active`, 'ok');
        }
      });

      this.allCards = newCards;
      this.saveCardsCache(this.allCards);
      this._markFetched('cards');
      if (data.provider_timed_out && !silent) {
        this.toast(this.i18nText('pago_timeout', 'Card service timed out. Please try again.'), 'error');
      }

      if (prevCardId != null) {
        const idx = this.allCards.findIndex((c) => c.id === prevCardId);
        this.activeCardIndex = idx >= 0 ? idx : (data.active_index || 0);
      } else if (!preserveSelection) {
        this.activeCardIndex = typeof data.active_index === 'number' ? data.active_index : 0;
      }

      if (!this.allCards.length) {
        this.currentCard = null;
        $('cardSelectorSection')?.classList.add('hidden');
        $('cardPendingNotice')?.classList.add('hidden');
        if ($('cardBalanceDisplay')) $('cardBalanceDisplay').textContent = '—';
        if ($('sumCard')) $('sumCard').textContent = 'No card';
        this.updateCardStatusSummary(null);
        this.renderPagoCardList();
        if (!silent) {
          showOutput('viewCardOutput', { message: 'No cards yet — request a virtual card below.' });
        }
        if (this._scheduleCardsPoll) this._scheduleCardsPoll();
        // Empty list: kick background Pago import without blocking hydration.
        if (shouldReconcile) {
          this.syncPagoCardsFromProvider({ silent: true, background: true }).catch(() => {});
        }
        return;
      }

      if (this.activeCardIndex >= this.allCards.length) this.activeCardIndex = 0;

      // Avoid tearing down the Cards UI on silent polls when nothing changed
      if (!unchanged || forceRefresh || !silent) {
        try {
          this.renderCardSelector();
          this.renderActiveCard(this.allCards[this.activeCardIndex]);
          this.populateReloadCardSelect();
        } catch (err) {
          console.warn('[Dashboard] legacy card chrome skipped:', err.message);
        }
        this.renderPagoCardList();
      }

      if (this._scheduleCardsPoll) this._scheduleCardsPoll();

      if (!silent) {
        showOutput('viewCardOutput', { cards: this.allCards.length, active: this.allCards[this.activeCardIndex] });
      }

      // Local list painted — reconcile with Pago in the background (non-blocking).
      if (shouldReconcile) {
        this.syncPagoCardsFromProvider({ silent: true, background: true }).catch(() => {});
      }
    } catch (err) {
      if (err.code === 'SENSITIVE_AUTH_REQUIRED') {
        if (!this.allCards.length) this.applyCachedCardsIfAvailable();
        this.openPinUnlockModal();
        if ($('sumCard') && !this.allCards.length) $('sumCard').textContent = '🔒 Locked';
        if (!this.allCards.length) this.updateCardStatusSummary(null);
      } else if (!silent) {
        // Soft errors: keep existing cards on screen so the page doesn't blank out
        if (err.message?.includes('404') || err.message?.includes('No cards')) {
          this.allCards = [];
          this.currentCard = null;
          this.clearCardsCache();
          $('cardSelectorSection')?.classList.add('hidden');
          if ($('sumCard')) $('sumCard').textContent = 'No card';
          this.updateCardStatusSummary(null);
        }
        showOutput('viewCardOutput', this.cardTimeoutMessage(err) || err.message, true);
      } else {
        console.warn('[Dashboard] silent loadAllCards failed:', err.message);
      }
    } finally {
      this._cardsLoading = false;
      const queued = this._cardsLoadQueued;
      this._cardsLoadQueued = null;
      if (queued) {
        // Replay any refresh that arrived while we were loading
        await this.loadAllCards(queued);
      }
    }
  },

  /** @deprecated use loadAllCards */
  async loadCard() {
    return this.loadAllCards();
  },

  clearStaleDepositDrafts() {
    const keys = (window.Eisy && window.Eisy.storageKeys) || {};
    [
      keys.PENDING_DEPOSIT || 'eisy_pending_deposit',
      keys.DEPOSIT_DRAFTS || 'eisy_deposit_drafts',
      keys.TEST_DEPOSITS || 'eisy_test_deposits',
      keys.DEPOSIT_RECEIPT || 'eisy_deposit_receipt',
    ].forEach((key) => {
      try { localStorage.removeItem(key); } catch (_) { /* ignore */ }
    });
  },

  readReceiptFileAsDataUrl(file, {
    onLoad,
    onError,
  } = {}) {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof onLoad === 'function') onLoad(reader.result);
    };
    reader.onerror = () => {
      const msg = 'Could not read the selected receipt file';
      if (typeof onError === 'function') onError(msg);
      else this.toast(msg, 'error');
    };
    reader.readAsDataURL(file);
  },

  async submitDepositProof({
    depositId,
    txnId,
    userNote,
    fileInput,
    base64,
    filename,
    requireReceipt = false,
  } = {}) {
    if (!depositId) throw new Error('Deposit ID is missing');
    if (!txnId) throw new Error('Transaction ID is required');

    const file = fileInput?.files?.[0] || null;
    const receiptBase64 = base64 || null;

    if (requireReceipt && !file && !receiptBase64) {
      throw new Error('Please upload a payment receipt screenshot before submitting');
    }

    if (file) {
      const formData = new FormData();
      formData.append('deposit_id', depositId);
      formData.append('kpay_transaction_id', txnId);
      if (userNote) formData.append('user_note', userNote);
      formData.append('screenshot', file, file.name || filename || 'receipt.jpg');
      return Auth.apiForm('/api/deposit/submit', formData, { sensitive: true });
    }

    const body = {
      deposit_id: parseInt(depositId, 10),
      kpay_transaction_id: txnId,
    };
    if (userNote) body.user_note = userNote;
    if (receiptBase64) {
      body.screenshot_base64 = receiptBase64;
      body.receipt_base64 = receiptBase64;
      body.screenshot_filename = filename || 'receipt.jpg';
    }

    return Auth.api('POST', '/api/deposit/submit', body, { sensitive: true });
  },

  previewDepositScreenshot() {
    const fileInput = $('depositScreenshot');
    const file = fileInput.files?.[0];
    if (!file) {
      this.clearDepositScreenshotPreview();
      return;
    }

    const isImage = file.type.startsWith('image/');
    const isVideo = file.type.startsWith('video/');
    if (!isImage && !isVideo) {
      this.toast('Please select an image or video file', 'error');
      fileInput.value = '';
      return;
    }

    this.clearDepositScreenshotPreview(false);
    this._depositReceiptFile = file;

    this.readReceiptFileAsDataUrl(file, {
      onLoad: (dataUrl) => {
        this._depositReceiptBase64 = dataUrl;
        this._depositReceiptUrl = dataUrl;
        this._proofPreviewUrl = dataUrl;
        this._proofPreviewName = file.name;
        this._proofPreviewType = isVideo ? 'video' : 'image';

        const img = $('depositScreenshotImg');
        const video = $('depositProofVideo');

        if (isImage) {
          if (img) {
            img.src = dataUrl;
            img.classList.remove('hidden');
          }
          video?.classList.add('hidden');
        } else {
          if (video) {
            video.src = dataUrl;
            video.classList.remove('hidden');
          }
          img?.classList.add('hidden');
        }

        $('depositScreenshotPreview')?.classList.remove('hidden');
        $('btnExpandProofPreview')?.classList.toggle('hidden', !isImage);
      },
    });
  },

  clearDepositScreenshotPreview(revoke = true) {
    const img = $('depositScreenshotImg');
    const video = $('depositProofVideo');

    if (revoke && this._proofPreviewUrl && String(this._proofPreviewUrl).startsWith('blob:')) {
      URL.revokeObjectURL(this._proofPreviewUrl);
    }
    this._proofPreviewUrl = null;
    this._proofPreviewName = null;
    this._proofPreviewType = null;
    this._depositReceiptBase64 = null;
    this._depositReceiptUrl = null;
    this._depositReceiptFile = null;

    if (img) {
      if (img.src?.startsWith('blob:')) URL.revokeObjectURL(img.src);
      img.src = '';
      img.classList.add('hidden');
    }

    if (video) {
      video.pause();
      if (video.src?.startsWith('blob:')) URL.revokeObjectURL(video.src);
      video.removeAttribute('src');
      video.load();
      video.classList.add('hidden');
    }

    if ($('depositScreenshot')) $('depositScreenshot').value = '';
    $('btnExpandProofPreview')?.classList.add('hidden');
    $('depositScreenshotPreview')?.classList.add('hidden');
  },

  /** Prefer https:// (or relative/data) so HTTPS pages avoid mixed-content media. */
  preferHttpsMediaUrl(src) {
    const trimmed = String(src || '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('data:') || trimmed.startsWith('/')) return trimmed;
    if (/^http:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed);
        u.protocol = 'https:';
        return u.href;
      } catch (_) {
        return trimmed.replace(/^http:\/\//i, 'https://');
      }
    }
    return trimmed;
  },

  openProofLightbox(src, caption, type = 'image') {
    const img = $('proofLightboxImg');
    const video = $('proofLightboxVideo');
    const safeSrc = this.preferHttpsMediaUrl(src);

    if (type === 'video') {
      img.classList.add('hidden');
      img.removeAttribute('src');
      video.src = safeSrc;
      video.classList.remove('hidden');
      video.play().catch(() => {});
    } else {
      video.pause();
      video.classList.add('hidden');
      video.removeAttribute('src');
      video.load();
      img.src = safeSrc;
      img.classList.remove('hidden');
    }

    $('proofLightboxCaption').textContent = caption || '';
    $('proofLightbox').classList.remove('hidden');
  },

  closeProofLightbox() {
    const video = $('proofLightboxVideo');
    video.pause();
    video.classList.add('hidden');
    video.removeAttribute('src');
    video.load();
    $('proofLightboxImg').classList.add('hidden');
    $('proofLightboxImg').src = '';
    $('proofLightbox').classList.add('hidden');
  },

  startPolling(ref) {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (typeof this._pollStop === 'function') {
      this._pollStop();
      this._pollStop = null;
    }
    let reviewHistoryLoaded = false;
    if (window.EisyHooks?.depositPolling?.startDepositStatusPolling && window.EisyServices?.deposit) {
      const handle = window.EisyHooks.depositPolling.startDepositStatusPolling({
        refCode: ref,
        intervalMs: 5000,
        getStatus: (code) => window.EisyServices.deposit.getStatus(code),
        onVerified: () => {
          if ($('depositStatus')) {
            $('depositStatus').textContent = 'Payment Verified!';
            $('depositStatus').className = 'status-line ok';
          }
          this.invalidateFetch('wallet', 'deposits', 'transactions');
          this.loadWallet({ force: true });
          this.loadTransactions();
          this.loadDepositHistory({ force: true });
        },
        onReview: () => {
          if ($('depositStatus')) $('depositStatus').textContent = 'Under admin review…';
          // History once on first review — avoid refetching every poll tick.
          if (!reviewHistoryLoaded) {
            reviewHistoryLoaded = true;
            this.invalidateFetch('deposits');
            this.loadDepositHistory({ force: true });
          }
        },
      });
      this.pollTimer = handle.timerRef?.() || null;
      this._pollStop = handle.stop;
      return;
    }
    this.pollTimer = setInterval(async () => {
      if (window.EisyScroll?.isScrolling?.()) return;
      try {
        const { deposit } = await Auth.api('GET', `/api/deposit/status/${ref}`);
        if (deposit.status === 'VERIFIED') {
          clearInterval(this.pollTimer);
          $('depositStatus').textContent = 'Payment Verified!';
          $('depositStatus').className = 'status-line ok';
          this.invalidateFetch('wallet', 'deposits', 'transactions');
          this.loadWallet({ force: true });
          this.loadTransactions();
          this.loadDepositHistory({ force: true });
        } else if (deposit.status === 'SUBMITTED' || deposit.status === 'UNDER_REVIEW') {
          $('depositStatus').textContent = 'Under admin review…';
          if (!reviewHistoryLoaded) {
            reviewHistoryLoaded = true;
            this.invalidateFetch('deposits');
            this.loadDepositHistory({ force: true });
          }
        }
      } catch (_) {}
    }, 5000);
  },

  log(msg, type) {
    if (window.EisyComponents?.activityLog?.log) {
      return window.EisyComponents.activityLog.log(msg, type);
    }
    const logEl = $('activityLog');
    if (!logEl) {
      console.log(`[Activity] ${msg}`);
      return;
    }
    const el = document.createElement('div');
    el.className = 'log-entry';
    el.innerHTML = `<span class="log-time">${new Date().toLocaleTimeString()}</span><span class="${type === 'error' ? 'log-err' : 'log-ok'}">${msg}</span>`;
    logEl.prepend(el);
  },
};

function showOutput(id, data, err) {
  const el = $(id);
  if (!el || el.classList.contains('hidden')) return;
  el.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  el.style.color = err ? '#ef4444' : '#8b9cb3';
}

document.addEventListener('DOMContentLoaded', () => {
  try {
    Dashboard.init();
  } catch (err) {
    console.error('[Dashboard] Fatal startup error:', err);
  }
});
