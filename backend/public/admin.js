/* Eisy Myanmar — Admin dashboard (RBAC session login) */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const TOKEN_KEY = (window.Eisy && window.Eisy.storageKeys && window.Eisy.storageKeys.ADMIN_TOKEN) || 'eisy_admin_token';
  const LEGACY_KEY = (window.Eisy && window.Eisy.storageKeys && window.Eisy.storageKeys.ADMIN_KEY_LEGACY) || 'eisy_admin_key';
  const PIPELINE_STORAGE_KEY = 'eisy_last_admin_pipeline';

  /** Core admin modules shown in the sidebar (Instant/Hub split removed). */
  const CORE_ADMIN_PAGES = new Set([
    'overview',
    'users',
    'deposits',
    'mmk-withdrawals',
    'support',
    'kyc-requests',
    'cards',
    'revenue',
    'settings',
    'admins',
  ]);

  const Admin = {
    token: null,
    key: null,
    user: null,
    permissions: [],
    pages: [],
    roleLabels: {},
    activeThreadId: null,
    supportFilters: { category: 'all', priority: 'all', status: 'all' },
    depositsById: {},
    pendingCardsById: {},
    issuedCardsById: {},
    cardFormEditMode: false,
    pendingReloadsById: {},
    pricingSettings: null,
    kycDocsBySubmissionId: {},
    _pipeline: null,
    _pipelineIsolated: false,
    /** In-flight GET dedupe — avoids duplicate parallel admin API calls. */
    _apiInflight: {},
    _fetchMeta: {},
    ADMIN_FETCH_TTL_MS: {
      users: 15000,
      deposits: 12000,
      settings: 60000,
      support: 8000,
    },

    userIdentityText(row) {
      const id = row && row.user_id != null && row.user_id !== '' ? row.user_id : row && row.id;
      const name = String((row && (row.user_name || row.name)) || '').trim();
      const email = String((row && (row.user_email || row.email)) || '').trim();
      const authId = String((row && row.auth_user_id) || '').trim();
      const parts = [];
      if (name) parts.push(name);
      if (email && email.toLowerCase() !== name.toLowerCase()) parts.push(email);
      if (id != null && id !== '') parts.push('#' + id);
      if (authId && authId !== String(id || '')) parts.push(authId);
      return parts.join(' · ') || 'User';
    },

    userIdentityHtml(row) {
      return '<span class="user-identity">' + this.esc(this.userIdentityText(row)).replace(/ · /g, '<br>') + '</span>';
    },

    /** Unified admin portal — no Instant/Hub chooser. */
    getPipeline() {
      return 'instant';
    },

    pipelineHref(_pipeline) {
      return '/admin';
    },

    rememberPipeline(_pipeline) {
      try {
        localStorage.setItem(PIPELINE_STORAGE_KEY, 'instant');
      } catch (_) { /* ignore */ }
    },

    lastPipeline() {
      return 'instant';
    },

    pagesForPipeline(_pipeline) {
      return CORE_ADMIN_PAGES;
    },

    pipelineDefaultPage(_pipeline) {
      if (this.hasPermission('master_wallet') && (!this.pages?.length || this.pages.includes('overview'))) {
        return 'overview';
      }
      if (this.pages?.includes('users')) return 'users';
      if (this.pages?.includes('deposits')) return 'deposits';
      if (this.pages?.includes('cards')) return 'cards';
      return this.pages?.[0] || 'users';
    },

    /**
     * Single unified admin shell (no Instant/Hub pipeline chrome).
     */
    applyPipelineIsolation() {
      const pipeline = this.getPipeline();
      this._pipeline = pipeline;
      document.documentElement.setAttribute('data-admin-pipeline', 'instant');
      this.rememberPipeline(pipeline);

      if (this._pipelineIsolated) {
        this.renderPipelineSwitcher();
        this.applyPipelineCopy();
        return pipeline;
      }
      this._pipelineIsolated = true;

      $('adminPipelineHub')?.remove();

      const loginTitle = $('adminLoginTitle');
      if (loginTitle) loginTitle.textContent = 'Eisymyanmar Admin';
      const loginSub = $('adminLoginSubtitle');
      if (loginSub) {
        loginSub.textContent = 'Users · Deposits & KYC · Virtual Cards · Settings';
      }

      this.renderPipelineSwitcher();
      this.applyPipelineCopy();

      const brandTitle = document.querySelector('.sidebar-brand-title');
      if (brandTitle) brandTitle.textContent = 'Eisymyanmar';
      const brandSub = document.querySelector('.sidebar-brand-sub');
      if (brandSub) brandSub.textContent = 'Admin Control';
      document.title = 'Eisymyanmar Admin';

      const userApp = $('adminUserAppLink');
      if (userApp) userApp.setAttribute('href', '/');

      return pipeline;
    },

    applyPipelineCopy() {
      const usersHeading = $('adminUsersHeading');
      if (usersHeading) {
        usersHeading.textContent = 'Users';
      }
      const usersHint = $('adminUsersHint');
      if (usersHint) {
        usersHint.textContent = 'All registered users and Supabase wallets, newest first. Change page size to scroll a shorter page or load everyone.';
      }
      const cardsHeading = $('adminCardsHeading');
      if (cardsHeading) cardsHeading.textContent = 'Virtual Cards';
      const cardsHint = $('adminCardsHint');
      if (cardsHint) {
        cardsHint.textContent = 'Review Pago virtual cards, pending requests, and reload approvals.';
      }
    },

    renderPipelineSwitcher() {
      const host = $('adminPipelineSwitcher');
      if (!host) return;
      host.innerHTML = '';
      host.classList.add('hidden');
    },

    renderPipelineHubChooser() {
      const box = $('adminPipelineHub');
      if (!box) return;
      box.classList.add('hidden');
      box.innerHTML = '';
    },

    /** Keep RBAC pages scoped to the core admin modules. */
    filterPagesForPipeline(pages) {
      const allowed = this.pagesForPipeline(this.getPipeline());
      return (pages || []).filter((p) => allowed.has(p));
    },

    init() {
      try {
        this.token = localStorage.getItem(TOKEN_KEY) || null;
        this.key = localStorage.getItem(LEGACY_KEY) || null;
        this.applyPipelineIsolation();
        this.bindLoginEvents();
        this.bindEvents();
        this.bindNavigation();
        this.bindI18n();
        this.initSupabase().catch((err) => console.warn('[Admin] Supabase init:', err.message));

        if (this.token) {
          document.documentElement.classList.add('has-session', 'app-hydrating');
          this.restoreSession().finally(() => this.markAppReady());
        } else {
          this.showLogin();
          this.maybeShowBootstrap();
          this.markAppReady();
        }
      } catch (err) {
        console.error('[Admin] init failed:', err);
        this.showBootError(err);
        this.markAppReady();
      }
    },

    markAppReady() {
      document.documentElement.classList.add('app-ready');
      document.documentElement.classList.remove('app-hydrating');
      const splash = $('adminBootSplash');
      if (splash) {
        splash.hidden = true;
        splash.setAttribute('aria-busy', 'false');
      }
    },

    hasPermission(perm) {
      return Array.isArray(this.permissions) && this.permissions.includes(perm);
    },

    showLogin() {
      const app = $('adminApp');
      const login = $('adminLogin');
      document.documentElement.classList.remove('has-session', 'app-hydrating');
      if (app) {
        app.classList.add('hidden');
        app.style.display = '';
      }
      if (login) {
        login.classList.remove('hidden');
        login.setAttribute('aria-hidden', 'false');
      }
    },

    showApp() {
      const app = $('adminApp');
      const login = $('adminLogin');
      document.documentElement.classList.add('has-session');
      if (login) {
        login.classList.add('hidden');
        login.setAttribute('aria-hidden', 'true');
      }
      if (app) {
        app.classList.remove('hidden');
        app.style.display = '';
      }
      this.renderPipelineSwitcher();
    },

    ensureVisible() {
      this.showApp();
    },

    showBootError(err) {
      this.showApp();
      const box = $('adminBootError');
      const message = err && err.message ? err.message : String(err);
      if (box) {
        box.textContent = 'Admin dashboard failed to start: ' + message;
        box.classList.add('visible');
      }
    },

    headers() {
      const h = { 'Content-Type': 'application/json' };
      if (this.token) h.Authorization = 'Bearer ' + this.token;
      if (this.key) h['X-Admin-Key'] = this.key;
      return h;
    },

    _adminFetchKey(method, path) {
      return `${String(method || 'GET').toUpperCase()} ${path}`;
    },

    _markAdminFetched(path) {
      this._fetchMeta[path] = Date.now();
    },

    _isAdminFresh(path, ttlMs) {
      const at = this._fetchMeta[path];
      if (!at) return false;
      return (Date.now() - at) < (ttlMs ?? 12000);
    },

    async api(method, path, body, opts = {}) {
      const m = String(method || 'GET').toUpperCase();
      const inflightKey = m === 'GET' && !opts.force ? this._adminFetchKey(m, path) : null;
      if (inflightKey && this._apiInflight[inflightKey]) {
        return this._apiInflight[inflightKey];
      }

      const run = (async () => {
        const res = await fetch(path, {
          method: m,
          headers: this.headers(),
          body: body != null ? JSON.stringify(body) : undefined,
          signal: opts.signal,
        });
        let data = {};
        try {
          data = await res.json();
        } catch (_) {
          data = {};
        }
        if (res.status === 401) {
          this.clearSession();
          this.showLogin();
          throw new Error(data.error || 'Admin session expired — please sign in again');
        }
        if (!res.ok) {
          throw new Error(data.error || res.statusText || ('HTTP ' + res.status));
        }
        if (m === 'GET') this._markAdminFetched(path);
        return data;
      })();

      if (inflightKey) {
        this._apiInflight[inflightKey] = run;
        run.finally(() => {
          if (this._apiInflight[inflightKey] === run) delete this._apiInflight[inflightKey];
        });
      }
      return run;
    },

    /** Warm non-visible tabs after idle — keeps login snappy. */
    scheduleBackgroundAdminWarm() {
      clearTimeout(this._adminWarmTimer);
      this._adminWarmTimer = setTimeout(() => {
        if (document.visibilityState !== 'visible') return;
        // Stagger warm fetches so Turso + Supabase are not hammered in one burst
        // (parallel loadAll was a common path into Admin auth / HTTP 504 errors).
        this.warmAdminTabsStaggered().catch(() => {});
      }, 15000);
    },

    async warmAdminTabsStaggered() {
      const pipeline = this._pipeline || this.getPipeline();
      if (!pipeline) return;
      const pageOk = (page) => !this.pagesForPipeline(pipeline) || this.pagesForPipeline(pipeline).has(page);
      const queue = [];
      if (pageOk('settings') && (this.hasPermission('settings_read') || this.hasPermission('rates'))) {
        queue.push(() => this.loadPricingSettings());
      }
      if (pageOk('overview') && (this.hasPermission('overview') || this.hasPermission('master_wallet'))) {
        queue.push(() => this.checkMasterWalletBalance());
      }
      if (pageOk('deposits') && this.hasPermission('deposits')) {
        queue.push(() => this.loadDeposits());
      }
      if (pageOk('users') && this.hasPermission('users')) {
        queue.push(() => this.loadUsers({ skipMirror: true }));
      }
      if (pageOk('mmk-withdrawals') && this.hasPermission('withdrawals')) {
        queue.push(() => this.loadUsdtWithdrawals());
      }
      if (pageOk('cards') && this.hasPermission('cards')) {
        queue.push(() => this.loadPendingCards());
        queue.push(() => this.loadIssuedCards());
      }
      if (pageOk('support') && this.hasPermission('support')) {
        queue.push(() => this.loadSupportThreads());
      }
      for (const run of queue) {
        if (document.visibilityState !== 'visible') return;
        try {
          await run();
        } catch (_) { /* ignore warm failures */ }
        await new Promise((r) => setTimeout(r, 350));
      }
    },

    async apiFormData(method, path, formData) {
      const headers = {};
      if (this.token) headers.Authorization = 'Bearer ' + this.token;
      if (this.key) headers['X-Admin-Key'] = this.key;
      const res = await fetch(path, {
        method,
        headers,
        body: formData,
      });
      let data = {};
      try {
        data = await res.json();
      } catch (_) {
        data = {};
      }
      if (res.status === 401) {
        this.clearSession();
        this.showLogin();
        throw new Error(data.error || 'Admin session expired — please sign in again');
      }
      if (!res.ok) {
        throw new Error(data.error || res.statusText || ('HTTP ' + res.status));
      }
      return data;
    },

    clearSession() {
      this.token = null;
      this.user = null;
      this.permissions = [];
      this.pages = [];
      try { localStorage.removeItem(TOKEN_KEY); } catch (_) { /* ignore */ }
    },

    applySession(data) {
      this.user = data.user || null;
      this.permissions = data.permissions || [];
      this.pages = this.filterPagesForPipeline(data.pages || []);
      if (data.role_labels) this.roleLabels = data.role_labels;
      if (data.sessionToken) {
        this.token = data.sessionToken;
        try { localStorage.setItem(TOKEN_KEY, this.token); } catch (_) { /* ignore */ }
      }
      this.updateSessionUi();
      this.applyRoleVisibility();
    },

    updateSessionUi() {
      const badge = $('adminStatusBadge');
      const meta = $('adminSessionMeta');
      const role = this.user?.admin_role || '';
      const label = this.user?.role_label || this.roleLabels[role] || role || 'Admin';
      if (badge) {
        badge.textContent = label;
        badge.className = 'badge badge-ok';
      }
      if (meta) {
        const email = this.user?.email || '';
        meta.innerHTML = email
          ? '<span class="admin-role-badge">' + this.esc(label) + '</span><div style="margin-top:0.35rem;font-size:0.78rem">' + this.esc(email) + '</div>'
          : '<span class="admin-role-badge">' + this.esc(label) + '</span>';
      }
    },

    applyRoleVisibility() {
      const pipeline = this._pipeline || this.getPipeline();
      const corePages = this.pagesForPipeline(pipeline);

      document.querySelectorAll('[data-admin-perm]').forEach((el) => {
        const perm = el.getAttribute('data-admin-perm');
        const page = el.getAttribute('data-page');
        const inCore = !page || corePages.has(page);
        const allowed = this.hasPermission(perm) && inCore;
        if (el.classList.contains('nav-item')) {
          el.style.display = allowed ? '' : 'none';
          if (!allowed) el.classList.remove('active');
        } else {
          el.classList.toggle('hidden', !allowed);
          el.style.display = allowed ? '' : 'none';
        }
      });

      const settingsForm = $('adminSettingsForm');
      if (settingsForm) {
        const canWrite = this.hasPermission('settings_write');
        settingsForm.querySelectorAll('input, select, textarea, button').forEach((input) => {
          input.disabled = !canWrite;
        });
      }

      const wrRefresh = $('wrRefreshBtn');
      if (wrRefresh && !this.hasPermission('withdrawal_rates_read')) {
        wrRefresh.disabled = true;
      }

      const allowedPages = this.pages && this.pages.length
        ? this.pages
        : [this.pipelineDefaultPage(pipeline)];
      const preferred = this.pipelineDefaultPage(pipeline);
      const preferredAllowed = allowedPages.includes(preferred) ? preferred : allowedPages[0];
      const current = (location.hash || '').replace(/^#admin-/, '') || null;
      if (current && allowedPages.includes(current)) {
        this.switchTab(current);
      } else if (preferredAllowed) {
        this.switchTab(preferredAllowed);
      }
    },

    async restoreSession() {
      try {
        document.documentElement.classList.add('app-hydrating');
        const data = await this.api('GET', '/api/admin/auth/me');
        this.applySession(data);
        this.showApp();
        // Do not block splash/ready on every admin table — load the active tab only,
        // then warm the rest in the background.
        this.loadActiveTabData();
        this.scheduleBackgroundAdminWarm();
      } catch (err) {
        console.warn('[Admin] session restore failed:', err.message);
        this.clearSession();
        this.showLogin();
        this.maybeShowBootstrap();
      } finally {
        document.documentElement.classList.remove('app-hydrating');
      }
    },

    async maybeShowBootstrap() {
      const box = $('adminBootstrapBox');
      if (!box) return;
      try {
        const res = await fetch('/api/admin/auth/status');
        const data = await res.json().catch(() => ({}));
        if (data.bootstrap_available) {
          box.classList.remove('hidden');
          const keyInput = $('adminBootstrapKey');
          const hint = $('adminBootstrapKeyHint');
          if (data.bootstrap_api_key && keyInput && !keyInput.value) {
            keyInput.value = data.bootstrap_api_key;
            keyInput.type = 'text';
          }
          if (hint) {
            if (data.bootstrap_api_key) {
              hint.textContent = data.uses_default_admin_api_key
                ? `Server ADMIN_API_KEY is unset — prefilled default: ${data.bootstrap_api_key}`
                : `Prefilled from server ADMIN_API_KEY (length ${data.bootstrap_api_key.length}).`;
              hint.classList.remove('hidden');
            } else {
              hint.classList.add('hidden');
            }
          }
        } else {
          box.classList.add('hidden');
        }
      } catch (_) {
        box.classList.add('hidden');
      }
    },

    bindLoginEvents() {
      $('adminLoginForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('adminLoginError');
        const btn = $('adminLoginBtn');
        if (errEl) {
          errEl.classList.add('hidden');
          errEl.textContent = '';
        }
        const setBusy = (busy) => {
          if (!btn) return;
          if (window.EisyHooks?.submitBusy?.setSubmitBusy) {
            window.EisyHooks.submitBusy.setSubmitBusy(btn, busy, {
              loadingLabel: 'Signing in…',
              idleLabel: 'Sign in',
            });
            return;
          }
          btn.disabled = busy;
        };
        setBusy(true);
        try {
          const email = ($('adminLoginEmail')?.value || '').trim();
          const password = $('adminLoginPassword')?.value || '';
          const res = await fetch('/api/admin/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Login failed');
          this.applySession(data);
          this.showApp();
          this.loadActiveTabData();
          this.scheduleBackgroundAdminWarm();
          this.showAdminToast('Signed in as ' + (data.user?.role_label || data.user?.admin_role), 'ok');
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || 'Login failed';
            errEl.classList.remove('hidden');
          }
        } finally {
          setBusy(false);
        }
      });

      $('adminBootstrapForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const errEl = $('adminBootstrapError');
        const btn = $('adminBootstrapBtn');
        if (errEl) {
          errEl.classList.add('hidden');
          errEl.textContent = '';
        }
        if (btn) btn.disabled = true;
        try {
          const adminKey = $('adminBootstrapKey')?.value || '';
          const res = await fetch('/api/admin/auth/bootstrap', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Admin-Key': adminKey,
            },
            body: JSON.stringify({
              name: ($('adminBootstrapName')?.value || '').trim(),
              email: ($('adminBootstrapEmail')?.value || '').trim(),
              password: $('adminBootstrapPassword')?.value || '',
              admin_api_key: adminKey,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Bootstrap failed');
          this.applySession(data);
          this.showApp();
          this.loadActiveTabData();
          this.scheduleBackgroundAdminWarm();
          this.showAdminToast('Super Admin created', 'ok');
        } catch (err) {
          if (errEl) {
            errEl.textContent = err.message || 'Bootstrap failed';
            errEl.classList.remove('hidden');
          }
        } finally {
          if (btn) btn.disabled = false;
        }
      });

      $('adminLogoutBtn')?.addEventListener('click', () => this.logout());
    },

    async logout() {
      try {
        if (this.token) await this.api('POST', '/api/admin/auth/logout');
      } catch (_) { /* ignore */ }
      this.clearSession();
      this.showLogin();
      this.maybeShowBootstrap();
    },

    switchTab(name) {
      if (this.pages && this.pages.length && !this.pages.includes(name)) {
        return;
      }
      if (typeof AppNav !== 'undefined' && AppNav.navigate) {
        AppNav.navigate(name, { pushHash: true });
        this.syncPageHeading(name);
        return;
      }
      this._showTabPanel(name);
      this.syncPageHeading(name);
    },

    syncPageHeading(page) {
      const titleEl = document.querySelector(`[data-page-title="${page}"]`);
      const heading = document.querySelector('.header .page-heading');
      if (!heading) return;
      if (page === 'cards') {
        heading.textContent = 'Virtual Cards';
        heading.removeAttribute('data-i18n');
        return;
      }
      if (page === 'deposits') {
        heading.textContent = 'Deposits & KYC Approvals';
        heading.removeAttribute('data-i18n');
        return;
      }
      if (titleEl) {
        heading.textContent = titleEl.textContent.trim();
        heading.removeAttribute('data-i18n');
      }
    },

    _showTabPanel(name) {
      if (name === 'withdrawal-rates') {
        this.switchTab(this.hasPermission('settings_read') ? 'settings' : 'users');
        return;
      }
      if (name === 'kyc-requests') {
        this.switchTab('deposits');
        return;
      }
      if (name === 'transactions') {
        this.switchTab(this.pipelineDefaultPage());
        return;
      }
      if (name === 'overview') {
        this.loadOverview();
      }
      if (name === 'deposits') {
        this.loadDeposits();
        if (this.hasPermission('kyc')) this.loadKycRequests();
      }
      if (name === 'mmk-withdrawals') {
        this.loadUsdtWithdrawals();
        if (this.hasPermission('master_wallet')) this.checkMasterWalletBalance();
      }
      if (name === 'support') this.loadSupportThreads();
      if (name === 'cards') {
        this.loadPagoAdminDashboard();
        this.loadPendingCards();
        this.loadIssuedCards();
        this.loadPendingReloads();
      }
      if (name === 'settings') {
        this.loadSettings();
        this.loadExchangeRateHistory();
      }
      if (name === 'kyc-requests') {
        this.loadKycRequests();
      }
      if (name === 'revenue') {
        this.loadRevenueDashboard();
      }
      if (name === 'transactions') {
        this.loadTransactions();
      }
      if (name === 'admins') {
        this.loadAdmins();
      }
    },

    loadOverview() {
      if (this.hasPermission('master_wallet')) this.checkMasterWalletBalance();
      if (this.hasPermission('withdrawal_rates_read')) this.loadWithdrawalRates();
    },

    /** Load only the visible admin tab so login/session restore feels instant. */
    loadActiveTabData() {
      if (this.hasPermission('settings_read') || this.hasPermission('rates')) {
        this.loadPricingSettings();
      }
      const page = (typeof AppNav !== 'undefined' && AppNav.currentPage)
        || (location.hash || '').replace(/^#admin-/, '')
        || this.pipelineDefaultPage(this.getPipeline());
      this._showTabPanel(page);
    },

    bindNavigation() {
      if (typeof AppNav === 'undefined') return;
      const pipeline = this._pipeline || this.getPipeline();
      AppNav.init({
        root: $('adminAppShell') || document,
        navSelector: '.sidebar-nav [data-page]',
        pageSelector: '.app-page[data-page]',
        defaultPage: this.pipelineDefaultPage(pipeline),
        hashPrefix: 'admin-',
        onChange: (page) => this._showTabPanel(page),
      });
    },

    bindEvents() {
      const refreshBtn = $('adminRefreshBtn');
      if (refreshBtn) refreshBtn.addEventListener('click', () => this.loadAll());

      $('btnRefreshRevenue')?.addEventListener('click', () => this.loadRevenueDashboard());
      $('netRevenuePanel')?.addEventListener('click', (event) => {
        const btn = event.target.closest('[data-net-period]');
        if (!btn || !this._netRevenue) return;
        this._netRevenuePeriod = btn.getAttribute('data-net-period') || 'all_time';
        this.renderNetRevenue(this._netRevenue);
      });

      $('adminCreateForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          await this.api('POST', '/api/admin/admins', {
            name: ($('newAdminName')?.value || '').trim() || undefined,
            email: ($('newAdminEmail')?.value || '').trim(),
            password: $('newAdminPassword')?.value || '',
            role: $('newAdminRole')?.value || 'finance_admin',
          });
          $('adminCreateForm').reset();
          this.showAdminToast('Admin saved', 'ok');
          this.loadAdmins();
        } catch (err) {
          this.showAdminToast(err.message || 'Failed to save admin', 'error');
        }
      });

      $('wrRefreshBtn')?.addEventListener('click', () => this.loadWithdrawalRates());
      $('btnEditRatesFees')?.addEventListener('click', () => {
        if (this.hasPermission('settings') || this.hasPermission('ledger')) {
          this.switchTab('settings');
          $('adminSettingsForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
          this.showAdminToast('Rates & Fees requires settings permission', 'error');
        }
      });

      const depositFilter = $('depositFilter');
      if (depositFilter) depositFilter.addEventListener('change', () => this.loadDeposits());

      $('usdtWithdrawalFilter')?.addEventListener('change', () => this.loadUsdtWithdrawals());
      $('p2pTrackFilter')?.addEventListener('change', () => this.applyP2pTrackFilter());
      $('p2pTrackRefreshBtn')?.addEventListener('click', () => this.applyP2pTrackFilter());
      $('mmkWithdrawalFilter')?.addEventListener('change', () => this.loadMmkWithdrawals());
      $('mmkWithdrawalRefreshBtn')?.addEventListener('click', () => this.loadMmkWithdrawals());
      document.querySelectorAll('[data-nav-page]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          const page = btn.getAttribute('data-nav-page');
          if (page) this.switchTab(page);
        });
      });
      document.querySelectorAll('[data-master-wallet-refresh]').forEach((btn) => {
        btn.addEventListener('click', () => this.checkMasterWalletBalance({ force: true }));
      });
      const bindAutoSweep = (selector, dryRun) => {
        document.querySelectorAll(selector).forEach((btn) => {
          btn.addEventListener('click', () => this.runTronAutoSweep({ dryRun, triggerBtn: btn }));
        });
      };
      bindAutoSweep('[data-tron-auto-sweep]', false);
      bindAutoSweep('[data-tron-auto-sweep-dry-run]', true);
      document.querySelectorAll('.js-tron-auto-sweep-limit').forEach((input) => {
        input.addEventListener('change', () => this.syncTronAutoSweepLimitInputs(input));
        input.addEventListener('input', () => this.syncTronAutoSweepLimitInputs(input));
      });
      document.querySelectorAll('[data-tron-deposit-scan]').forEach((btn) => {
        btn.addEventListener('click', () => this.runTronDepositScan({ triggerBtn: btn }));
      });
      if (this.hasPermission('master_wallet')) {
        this.loadTronAutoSweepStatus().catch(() => {});
      }

      const usdtWdTable = $('usdtWithdrawalsTable');
      if (usdtWdTable) {
        usdtWdTable.addEventListener('click', (e) => {
          const complete = e.target.closest('[data-action="complete-usdt-wd"]');
          const reject = e.target.closest('[data-action="reject-usdt-wd"]');
          if (complete) {
            this.reviewUsdtWithdrawal(complete.getAttribute('data-id'), 'complete', { triggerBtn: complete });
            return;
          }
          if (reject) {
            this.reviewUsdtWithdrawal(reject.getAttribute('data-id'), 'reject', { triggerBtn: reject });
          }
        });
      }

      const mmkWdTable = $('mmkWithdrawalsTable');
      if (mmkWdTable) {
        mmkWdTable.addEventListener('click', (e) => {
          const complete = e.target.closest('[data-action="complete-mmk-wd"]');
          const reject = e.target.closest('[data-action="reject-mmk-wd"]');
          // Always use the source-aware MMK bank payout handlers — WB-* and WM-*
          // share numeric IDs across tables, so data-source / data-queue-key are required.
          if (complete) {
            this.reviewMmkWithdrawal(complete.getAttribute('data-id'), 'complete', { triggerBtn: complete });
            return;
          }
          if (reject) {
            this.reviewMmkWithdrawal(reject.getAttribute('data-id'), 'reject', { triggerBtn: reject });
          }
        });
      }

      const depositsTable = $('depositsTable');
      if (depositsTable) {
        depositsTable.addEventListener('click', (e) => {
          const approve = e.target.closest('[data-action="approve-deposit"]');
          const reject = e.target.closest('[data-action="reject-deposit"]');
          const viewReceipt = e.target.closest('[data-action="view-deposit-receipt"]');
          const proof = e.target.closest('.proof-thumb-btn');

          if (viewReceipt) {
            e.preventDefault();
            this.openDepositReceiptModal(viewReceipt.dataset.id);
          } else if (approve) {
            e.preventDefault();
            e.stopPropagation();
            if (approve.disabled) return;
            this.reviewDeposit(approve.dataset.id, 'approve', { triggerBtn: approve });
          } else if (reject) {
            e.preventDefault();
            e.stopPropagation();
            if (reject.disabled) return;
            this.reviewDeposit(reject.dataset.id, 'reject', { triggerBtn: reject });
          } else if (proof) {
            e.preventDefault();
            this.openProofLightbox(proof.dataset.src, proof.dataset.caption, proof.dataset.type || 'image');
          }
        });
      }

      $('depositReceiptReviewClose')?.addEventListener('click', () => this.closeDepositReceiptModal());
      $('depositReceiptReviewModal')?.querySelector('.deposit-receipt-review-backdrop')
        ?.addEventListener('click', () => this.closeDepositReceiptModal());
      $('depositReceiptApprove')?.addEventListener('click', () => {
        if (this.activeDepositReceiptId) {
          const btn = $('depositReceiptApprove');
          this.reviewDeposit(this.activeDepositReceiptId, 'approve', {
            closeReceiptModal: true,
            triggerBtn: btn,
          });
        }
      });
      $('depositReceiptReject')?.addEventListener('click', () => {
        if (this.activeDepositReceiptId) {
          const btn = $('depositReceiptReject');
          this.reviewDeposit(this.activeDepositReceiptId, 'reject', {
            closeReceiptModal: true,
            triggerBtn: btn,
          });
        }
      });
      const depositReceiptImg = $('depositReceiptImg');
      if (depositReceiptImg) {
        depositReceiptImg.addEventListener('error', () => this.showDepositReceiptPlaceholder());
      }

      const issueForm = $('issueCardAdminForm');
      if (issueForm) {
        issueForm.addEventListener('submit', (e) => {
          e.preventDefault();
          this.submitIssueCardAdminForm();
        });
      }
      $('issueCardAdminReset')?.addEventListener('click', () => this.resetIssueCardAdminForm());

      const balanceForm = $('balanceAdjustForm');
      if (balanceForm) {
        balanceForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const out = $('balanceAdjustLegacyOut');
          try {
            const data = await this.api('POST', '/api/admin/balance/adjust', {
              user_id: parseInt($('adjUserId').value, 10),
              amount_mmk: parseFloat($('adjAmountMmk').value),
              wallet_type: 'mmk',
              reason: $('adjReason').value.trim() || 'Admin MMK adjustment',
            });
            if (out) out.textContent = JSON.stringify(data, null, 2);
            this.loadUsers();
            this.loadTransactions();
          } catch (err) {
            if (out) out.textContent = err.message;
          }
        });
      }

      const balanceUsdtForm = $('balanceAdjustUsdtForm');
      if (balanceUsdtForm) {
        balanceUsdtForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const out = $('balanceAdjustOut');
          try {
            const data = await this.api('POST', '/api/admin/balance/adjust', {
              user_id: parseInt($('adjUsdtUserId').value, 10),
              amount_usdt: parseFloat($('adjAmountUsdt').value),
              wallet_type: 'usdt',
              reason: $('adjUsdtReason').value.trim() || 'Admin USDT adjustment',
            });
            if (out) out.textContent = JSON.stringify(data, null, 2);
            this.loadUsers();
            this.loadTransactions();
          } catch (err) {
            if (out) out.textContent = err.message;
          }
        });
      }

      $('usersBackfillWalletsBtn')?.addEventListener('click', () => this.backfillUserWallets());
      $('usersSearchBtn')?.addEventListener('click', () => this.loadUsers({ reset: true }));
      $('usersRefreshBtn')?.addEventListener('click', () => this.loadUsers({ reset: true }));
      $('usersSearchInput')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.loadUsers({ reset: true });
        }
      });
      $('usersStatusFilter')?.addEventListener('change', () => this.loadUsers({ reset: true }));
      $('usersSort')?.addEventListener('change', () => this.loadUsers({ reset: true }));
      $('usersPageSize')?.addEventListener('change', () => this.loadUsers({ reset: true }));
      $('deleteUserModalClose')?.addEventListener('click', () => this.closeDeleteUserModal());
      $('deleteUserCancel')?.addEventListener('click', () => this.closeDeleteUserModal());
      $('deleteUserModal')?.querySelector('.delete-user-modal-backdrop')
        ?.addEventListener('click', () => this.closeDeleteUserModal());
      $('deleteUserConfirmBtn')?.addEventListener('click', () => this.submitDeleteUser());
      $('usersPrevBtn')?.addEventListener('click', () => this.usersGoPrevPage());
      $('usersNextBtn')?.addEventListener('click', () => this.usersGoNextPage());
      $('usersLoadMoreBtn')?.addEventListener('click', () => this.usersLoadMore());

      const balanceUsdForm = $('balanceAdjustUsdForm');
      if (balanceUsdForm) {
        balanceUsdForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const out = $('balanceAdjustLegacyOut');
          try {
            const data = await this.api('POST', '/api/admin/balance/adjust', {
              user_id: parseInt($('adjUsdUserId').value, 10),
              amount_usd: parseFloat($('adjAmount').value),
              wallet_type: 'usd',
              reason: $('adjReason')?.value.trim() || 'Admin USD adjustment',
            });
            if (out) out.textContent = JSON.stringify(data, null, 2);
            this.loadUsers();
          } catch (err) {
            if (out) out.textContent = err.message;
          }
        });
      }

      const txFilterBtn = $('txFilterBtn');
      if (txFilterBtn) txFilterBtn.addEventListener('click', () => this.loadTransactions());

      this.initTxCsvExportControls();

      const txCategoryTabs = $('txCategoryTabs');
      if (txCategoryTabs) {
        this.txCategory = this.txCategory || 'usdt_deposit';
        txCategoryTabs.querySelectorAll('[data-tx-category]').forEach((btn) => {
          btn.addEventListener('click', () => {
            this.txCategory = btn.dataset.txCategory || 'usdt_deposit';
            txCategoryTabs.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
            btn.classList.add('active');
            const exportSource = $('txExportSource');
            if (exportSource && exportSource.querySelector('option[value="' + this.txCategory + '"]')) {
              exportSource.value = this.txCategory;
            }
            this.loadTransactions();
          });
        });
      }

      $('adminPagoRefreshBtn')?.addEventListener('click', () => this.loadPagoAdminDashboard({ force: true }));
      $('adminPagoCardsSearchBtn')?.addEventListener('click', () => this.loadPagoAdminAllCards());
      $('adminPagoEmailFilter')?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          this.loadPagoAdminAllCards();
        }
      });

      const pendingCardsTable = $('pendingCardsTable');
      if (pendingCardsTable) {
        pendingCardsTable.addEventListener('click', (e) => {
          const issue = e.target.closest('[data-action="issue-card"]');
          const reject = e.target.closest('[data-action="reject-card"]');
          const proof = e.target.closest('.proof-thumb-btn');

          if (issue) {
            e.preventDefault();
            this.openIssueCardModal(parseInt(issue.dataset.id, 10));
          } else if (reject) {
            e.preventDefault();
            this.rejectPendingCard(parseInt(reject.dataset.id, 10));
          } else if (proof) {
            e.preventDefault();
            this.openProofLightbox(proof.dataset.src, proof.dataset.caption, proof.dataset.type || 'image');
          }
        });
      }

      $('issueCardModalClose')?.addEventListener('click', () => this.closeIssueCardModal());
      $('issueCardModalCancel')?.addEventListener('click', () => this.closeIssueCardModal());
      $('issueCardModal')?.querySelector('.issue-card-modal-backdrop')
        ?.addEventListener('click', () => this.closeIssueCardModal());
      $('issueCardModalForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        this.submitIssueCardModal();
      });

      $('balanceAdjustModalClose')?.addEventListener('click', () => this.closeBalanceAdjustModal());
      $('balanceAdjustModalCancel')?.addEventListener('click', () => this.closeBalanceAdjustModal());
      $('balanceAdjustModal')?.querySelector('.balance-adjust-modal-backdrop')
        ?.addEventListener('click', () => this.closeBalanceAdjustModal());
      $('withdrawalProofModalClose')?.addEventListener('click', () => this.closeWithdrawalProofModal());
      $('withdrawalProofModalCancel')?.addEventListener('click', () => this.closeWithdrawalProofModal());
      $('withdrawalProofModal')?.querySelector('.withdrawal-proof-modal-backdrop')
        ?.addEventListener('click', () => this.closeWithdrawalProofModal());
      $('withdrawalProofForm')?.addEventListener('submit', (e) => {
        e.preventDefault();
        this.submitWithdrawalProofModal();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!$('balanceAdjustModal')?.classList.contains('hidden')) {
          this.closeBalanceAdjustModal();
        }
        if (!$('withdrawalProofModal')?.classList.contains('hidden')) {
          this.closeWithdrawalProofModal();
        }
      });

      const pendingReloadsTable = $('pendingReloadsTable');
      if (pendingReloadsTable) {
        pendingReloadsTable.addEventListener('click', (e) => {
          const approve = e.target.closest('[data-action="approve-reload"]');
          const reject = e.target.closest('[data-action="reject-reload"]');
          if (approve) {
            e.preventDefault();
            this.approvePendingReload(parseInt(approve.dataset.id, 10));
          } else if (reject) {
            e.preventDefault();
            this.rejectPendingReload(parseInt(reject.dataset.id, 10));
          }
        });
      }

      const issuedCardsTable = $('issuedCardsTable');
      if (issuedCardsTable) {
        issuedCardsTable.addEventListener('click', (e) => {
          const editBtn = e.target.closest('[data-action="edit-card"]');
          const statusBtn = e.target.closest('[data-action="update-card-status"]');
          if (editBtn) {
            e.preventDefault();
            const cardId = parseInt(editBtn.dataset.id, 10);
            const card = this.issuedCardsById[cardId];
            if (card) this.openEditCardForm(card);
            return;
          }
          if (statusBtn) {
            e.preventDefault();
            const cardId = parseInt(statusBtn.dataset.id, 10);
            const row = statusBtn.closest('tr');
            const select = row?.querySelector('[data-card-status-select]');
            const reasonInput = row?.querySelector('[data-card-status-reason]');
            if (!select) return;
            this.updateIssuedCardStatus(cardId, select.value, reasonInput?.value?.trim() || '');
          }
        });
      }

      const usersTable = $('usersTable');
      if (usersTable) {
        usersTable.addEventListener('click', (e) => {
          const btn = e.target.closest('.view-card-requests');
          if (btn) {
            this.switchTab('cards');
            return;
          }
          if (e.target.closest('.actions-cell') || e.target.closest('button')) return;
          const row = e.target.closest('tr.user-directory-row');
          if (!row || !row.dataset.userId) return;
          if (typeof this.openUserDetailModal === 'function') {
            this.openUserDetailModal({
              id: row.dataset.userId,
              name: row.dataset.userName || '',
              email: row.dataset.userEmail || '',
            });
          }
        });
      }

      const supportReplyForm = $('supportReplyForm');
      if (supportReplyForm) {
        supportReplyForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          if (!this.activeThreadId) return;
          const message = ($('supportReplyText')?.value || '').trim();
          if (!message) return;
          try {
            await this.api('POST', '/api/admin/support/threads/' + this.activeThreadId + '/reply', {
              message,
            });
            $('supportReplyText').value = '';
            this.openThread(this.activeThreadId);
          } catch (err) {
            alert(err.message);
          }
        });
      }

      const supportCloseBtn = $('supportCloseBtn');
      if (supportCloseBtn) {
        supportCloseBtn.addEventListener('click', async () => {
          if (!this.activeThreadId) return;
          try {
            await this.api('POST', '/api/admin/support/threads/' + this.activeThreadId + '/close', {});
            this.activeThreadId = null;
            const replyForm = $('supportReplyForm');
            if (replyForm) replyForm.classList.add('hidden');
            $('supportTaskMeta')?.classList.add('hidden');
            this.closeSupportTicketModal();
            this.loadSupportThreads();
          } catch (err) {
            alert(err.message);
          }
        });
      }

      $('supportTicketModalClose')?.addEventListener('click', () => this.closeSupportTicketModal());
      $('supportTicketModalBackdrop')?.addEventListener('click', () => this.closeSupportTicketModal());
      document.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        const modal = $('supportTicketModal');
        if (modal && !modal.classList.contains('hidden')) this.closeSupportTicketModal();
      });
      document.querySelectorAll('[data-support-status]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const value = btn.getAttribute('data-support-status') || 'pending';
          if ($('supportTaskStatus')) $('supportTaskStatus').value = value;
          this.syncSupportStatusButtons(value);
          if (this.activeThreadId) this.saveSupportTaskMeta();
        });
      });
      $('supportTaskStatus')?.addEventListener('change', () => {
        const value = $('supportTaskStatus')?.value || 'pending';
        this.syncSupportStatusButtons(value);
        if (this.activeThreadId) this.saveSupportTaskMeta();
      });

      ['supportCategoryFilter', 'supportPriorityFilter', 'supportStatusFilter'].forEach((id) => {
        $(id)?.addEventListener('change', () => {
          this.supportFilters = {
            category: $('supportCategoryFilter')?.value || 'all',
            priority: $('supportPriorityFilter')?.value || 'all',
            status: $('supportStatusFilter')?.value || 'all',
          };
          this.loadSupportThreads();
        });
      });
      $('btnRefreshSupportTasks')?.addEventListener('click', () => this.loadSupportThreads());
      $('supportSaveTaskMetaBtn')?.addEventListener('click', () => this.saveSupportTaskMeta());

      const kycViewerClose = $('kycDocumentViewerClose');
      if (kycViewerClose) kycViewerClose.addEventListener('click', () => this.closeKycDocumentViewer());

      const kycViewerModal = $('kycDocumentViewerModal');
      if (kycViewerModal) {
        const kycBackdrop = kycViewerModal.querySelector('.kyc-doc-viewer-backdrop');
        if (kycBackdrop) kycBackdrop.addEventListener('click', () => this.closeKycDocumentViewer());
        const kycImg = $('kycDocumentViewerImg');
        if (kycImg) {
          kycImg.addEventListener('error', () => this.showKycDocumentPlaceholder('Unable to load document image'));
        }
      }

      const proofClose = $('adminProofLightboxClose');
      if (proofClose) proofClose.addEventListener('click', () => this.closeProofLightbox());

      const lightbox = $('adminProofLightbox');
      if (lightbox) {
        const backdrop = lightbox.querySelector('.admin-proof-backdrop');
        if (backdrop) backdrop.addEventListener('click', () => this.closeProofLightbox());
      }

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          this.closeIssueCardModal();
          this.closeDepositReceiptModal();
          this.closeKycDocumentViewer();
          this.closeP2pDisputeReviewModal();
          this.closeProofLightbox();
        }
      });

      $('p2pDisputeReviewClose')?.addEventListener('click', () => this.closeP2pDisputeReviewModal());
      $('p2pDisputeReviewModal')?.querySelector('.p2p-dispute-review-backdrop')
        ?.addEventListener('click', () => this.closeP2pDisputeReviewModal());

      const settingsForm = $('adminSettingsForm');
      if (settingsForm) {
        settingsForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const out = $('adminSettingsOut');
          try {
            const legacyRate = $('settingExchangeRate')?.value;
            const legacyMinMmk = $('settingMinMmkWithdrawal')?.value;
            const legacyEff = $('settingEffectiveDate')?.value;
            const data = await this.api('PUT', '/api/admin/settings', {
              mmk_to_usd_rate: parseFloat(
                legacyRate || this.pricingSettings?.mmk_to_usd_rate || '4500'
              ),
              effective_date: legacyEff || this.pricingSettings?.rate_effective_date || this.todayDateInputValue(),
              card_issuance_fee_usd: parseFloat($('settingCardFee').value),
              card_funding_fee_percent: parseFloat($('settingFundingFeePercent')?.value || '0'),
              minimum_initial_deposit_usd: parseFloat($('settingMinDeposit').value),
              card_reload_fee_usd: parseFloat($('settingCardReloadFixed')?.value || '0'),
              card_reload_fee_percent: parseFloat($('settingReloadFeePercent')?.value || '0'),
              card_reload_fee_minimum_usd: parseFloat($('settingCardReloadMinFee')?.value || '0'),
              minimum_usdt_deposit: parseFloat($('settingMinUsdtDeposit')?.value || '5'),
              minimum_usdt_reload: parseFloat($('settingMinUsdtReload')?.value || '5'),
              deposit_service_fee_mode: 'fixed_plus_percent',
              deposit_service_fee_fixed_usdt: parseFloat($('settingDepositFeeFixed')?.value || '0'),
              deposit_service_fee_percent: parseFloat($('settingDepositFeePercent')?.value || '2'),
              withdrawal_service_fee_mode: 'fixed_plus_percent',
              withdrawal_service_fee_fixed_usdt: parseFloat($('settingWithdrawFeeFixed')?.value || '0'),
              withdrawal_service_fee_percent: parseFloat($('settingWithdrawFeePercent')?.value || '4'),
              withdrawal_service_fee_minimum_usdt: parseFloat($('settingWithdrawFeeMinUsdt')?.value || '0'),
              minimum_usdt_withdrawal: parseFloat($('settingMinUsdtWithdrawal')?.value || '10'),
              minimum_mmk_withdrawal: parseFloat(
                legacyMinMmk || this.pricingSettings?.minimum_mmk_withdrawal || '10000'
              ),
              updated_by: this.user?.email || this.user?.name || 'admin',
            });
            if (out) {
              out.classList.remove('hidden');
              out.textContent = 'Saved.';
            }
            if ($('adminSettingsSaveHint')) $('adminSettingsSaveHint').textContent = 'Saved.';
            this.showAdminToast('Pricing saved', 'ok');
            this.pricingSettings = data.pricing;
            this.updateRateBadge(data.current_rate);
            this.loadExchangeRateHistory();
            await this.loadSettings();
            if (this.hasPermission('withdrawal_rates_read')) this.loadWithdrawalRates();
          } catch (err) {
            if (out) out.textContent = err.message;
          }
        });
      }

      $('kycStatusFilter')?.addEventListener('change', () => this.loadKycRequests());
      $('btnRefreshKycRequests')?.addEventListener('click', () => this.loadKycRequests());
      $('kycRequestsTable')?.addEventListener('click', (e) => {
        const approve = e.target.closest('[data-kyc-approve]');
        const reject = e.target.closest('[data-kyc-reject]');
        const viewDoc = e.target.closest('[data-kyc-view]');
        if (approve) this.approveKycRequest(parseInt(approve.dataset.id, 10));
        if (reject) this.rejectKycRequest(parseInt(reject.dataset.id, 10));
        if (viewDoc) {
          e.preventDefault();
          e.stopPropagation();
          const submissionId = parseInt(viewDoc.dataset.submissionId, 10);
          const docType = viewDoc.dataset.doc;
          this.openKycDocumentFromTable(submissionId, docType);
        }
      });

      const p2pDisputesTable = $('p2pDisputesTable');
      if (p2pDisputesTable) {
        p2pDisputesTable.addEventListener('click', (e) => {
          const review = e.target.closest('[data-action="review-p2p-dispute"]');
          if (review) {
            e.preventDefault();
            e.stopPropagation();
            const key = review.dataset.disputeKey;
            const dispute = this._p2pDisputeByKey?.[key];
            if (dispute) this.openP2pDisputeReviewModal(dispute);
            return;
          }
          const release = e.target.closest('[data-action="resolve-p2p-dispute-release"]');
          const refund = e.target.closest('[data-action="resolve-p2p-dispute-refund"]');
          if (!release && !refund) return;
          e.preventDefault();
          e.stopPropagation();
          const btn = release || refund;
          if (btn.disabled) return;
          const orderType = btn.dataset.orderType;
          const orderId = parseInt(btn.dataset.id, 10);
          const resolution = release ? 'force_release' : 'refund';
          this.resolveP2pDispute(orderType, orderId, resolution, btn);
        });
      }

      const p2pBuyOrdersTable = $('p2pBuyOrdersTable');
      if (p2pBuyOrdersTable) {
        p2pBuyOrdersTable.addEventListener('click', (e) => {
          const proofBtn = e.target.closest('[data-action="view-p2p-payment-proof"]');
          if (proofBtn) {
            e.preventDefault();
            const src = proofBtn.dataset.proofSrc;
            const type = proofBtn.dataset.proofType || 'image';
            if (src) this.openProofLightbox(src, 'Buyer payment proof', type);
            return;
          }
          const release = e.target.closest('[data-action="release-p2p-buy"]');
          const reject = e.target.closest('[data-action="reject-p2p-buy"]');
          if (release) this.releaseP2pBuyOrder(parseInt(release.dataset.id, 10));
          if (reject) this.rejectP2pBuyOrder(parseInt(reject.dataset.id, 10));
        });
      }

      const p2pSellOrdersTable = $('p2pSellOrdersTable');
      if (p2pSellOrdersTable) {
        p2pSellOrdersTable.addEventListener('click', (e) => {
          const reject = e.target.closest('[data-action="reject-p2p-sell"]');
          if (reject) this.rejectP2pSellOrder(parseInt(reject.dataset.id, 10));
        });
      }

      const p2pTrackerTable = $('p2pTrackerTable');
      if (p2pTrackerTable) {
        p2pTrackerTable.addEventListener('click', (e) => {
          const release = e.target.closest('[data-action="resolve-p2p-dispute-release"]');
          const refund = e.target.closest('[data-action="resolve-p2p-dispute-refund"]');
          if (!release && !refund) return;
          e.preventDefault();
          const btn = release || refund;
          if (btn.disabled) return;
          this.resolveP2pDispute(
            btn.dataset.orderType,
            parseInt(btn.dataset.id, 10),
            release ? 'force_release' : 'refund',
            btn
          );
        });
      }
    },

    bindI18n() {
      document.addEventListener('eisy:langchange', () => this.onLanguageChange());
    },

    async initSupabase() {
      if (typeof window.SupabaseBridge === 'undefined') {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      if (!window.SupabaseBridge) return;
      await window.SupabaseBridge.init();
      if (!window.SupabaseBridge.isReady()) return;
      window.SupabaseBridge.subscribeAdmin({
        onDeposits: () => this.scheduleDepositsRefresh(),
        onCards: () => this.loadPendingCards(),
        onReloads: () => this.loadPendingReloads(),
        onWallets: () => {},
        onSupport: (payload) => this.onSupportRealtime(payload),
        onSupportMessage: (payload) => this.onSupportMessageRealtime(payload),
      });
    },

    onSupportRealtime(payload) {
      const row = payload?.new || payload?.old || null;
      const eventType = payload?.eventType || payload?.event || '';
      if (row && String(row.priority || '').toLowerCase() === 'high') {
        this.showSupportUrgentToast(row, eventType);
      }
      // Refresh queue when Support tab is open (or always keep list fresh).
      if (typeof AppNav !== 'undefined' && AppNav.currentPage === 'support') {
        this.loadSupportThreads();
      } else {
        clearTimeout(this._supportRealtimeTimer);
        this._supportRealtimeTimer = setTimeout(() => this.loadSupportThreads(), 400);
      }
    },

    onSupportMessageRealtime(payload) {
      const row = payload?.new || null;
      if (!row) return;
      const threadId = Number(row.thread_id);
      if (this.activeThreadId && threadId === Number(this.activeThreadId)) {
        // Refresh open conversation immediately when Telegram/admin/customer posts.
        this.openThread(this.activeThreadId);
      } else {
        this.loadSupportThreads();
      }
    },

    showSupportUrgentToast(row, eventType) {
      const el = $('supportUrgentToast');
      if (!el) return;
      const cat = this.supportCategoryLabel(row.category);
      const subject = row.subject || 'Support task';
      const who = this.userIdentityText(row);
      const verb = String(eventType).toUpperCase() === 'INSERT' ? 'New' : 'Updated';
      el.classList.remove('hidden');
      el.innerHTML =
        '<strong>' + this.esc(verb) + ' HIGH priority</strong> · ' +
        this.esc(cat) + ' — ' + this.esc(subject) +
        '<br/><small>' + this.esc(who) + '</small>' +
        ' <button type="button" class="btn btn-secondary btn-sm" id="supportUrgentGoto">Open Support</button>';
      $('supportUrgentGoto')?.addEventListener('click', () => {
        el.classList.add('hidden');
        if (typeof AppNav !== 'undefined') AppNav.navigate('support', { pushHash: true });
        this.loadSupportThreads().then(() => {
          if (row.id) this.openThread(Number(row.id));
        });
      });
      clearTimeout(this._supportToastTimer);
      this._supportToastTimer = setTimeout(() => el.classList.add('hidden'), 12000);
    },

    supportCategoryLabel(value) {
      const map = {
        mmk_payouts: 'MMK Payouts',
        card_issuing: 'Card Issuing Issues',
        general: 'General',
        deposit: 'Deposit',
        card: 'Card',
        account: 'Account',
        technical: 'Technical',
      };
      return map[value] || value || 'General';
    },

    supportStatusLabel(value) {
      const map = {
        pending: 'Open',
        in_progress: 'In Progress',
        completed: 'Closed',
        failed: 'Failed',
        open: 'Open',
        closed: 'Closed',
        resolved: 'Closed',
      };
      return map[value] || value || 'Open';
    },

    supportPriorityLabel(value) {
      const map = { high: 'High', medium: 'Medium', low: 'Low', urgent: 'High', normal: 'Medium' };
      return map[value] || value || 'Medium';
    },

    scheduleDepositsRefresh() {
      clearTimeout(this._depositsRefreshTimer);
      this._depositsRefreshTimer = setTimeout(() => {
        // Prefer API after realtime events so status changes stick
        this.loadDeposits({ forceApi: true });
      }, 350);
    },

    onLanguageChange() {
      if (typeof I18n !== 'undefined') I18n.apply(document);
      if (typeof AppNav !== 'undefined' && AppNav.currentPage) {
        const titleEl = document.querySelector(`[data-page-title="${AppNav.currentPage}"]`);
        const heading = document.querySelector('.page-heading');
        if (titleEl && heading) {
          const key = titleEl.getAttribute('data-i18n');
          if (key && typeof t === 'function') heading.textContent = t(key);
        }
      }
      this.setIssueCardFormEditMode(this.cardFormEditMode);
      if (this.pricingSettings) this.updateRateBadge(this.pricingSettings);
      this.loadPendingCards();
      this.loadIssuedCards();
      this.loadPendingReloads();
      this.loadDeposits();
    },

    loadAll() {
      const pipeline = this._pipeline || this.getPipeline();
      if (!pipeline) return Promise.resolve([]);
      const pageOk = (page) => !this.pagesForPipeline(pipeline) || this.pagesForPipeline(pipeline).has(page);
      const tasks = [];
      if (pageOk('settings') && (this.hasPermission('settings_read') || this.hasPermission('rates'))) {
        tasks.push(this.loadPricingSettings());
      }
      if (pageOk('deposits') && this.hasPermission('deposits')) {
        tasks.push(this.loadDeposits());
      }
      if (pageOk('mmk-withdrawals') && this.hasPermission('withdrawals')) {
        tasks.push(this.loadUsdtWithdrawals());
      }
      if (pageOk('cards') && this.hasPermission('cards')) {
        tasks.push(
          Promise.resolve(this.loadPagoAdminDashboard()),
          this.loadPendingCards(),
          this.loadIssuedCards(),
          this.loadPendingReloads()
        );
      }
      if (pageOk('users') && this.hasPermission('users')) tasks.push(this.loadUsers());
      if (pageOk('transactions') && this.hasPermission('transactions')) tasks.push(this.loadTransactions());
      if (pageOk('admins') && this.hasPermission('manage_admins')) tasks.push(this.loadAdmins());
      if (pageOk('overview') && (this.hasPermission('overview') || this.hasPermission('master_wallet'))) {
        tasks.push(this.checkMasterWalletBalance());
      }
      if (pageOk('overview') && this.hasPermission('withdrawal_rates_read')) {
        tasks.push(this.loadWithdrawalRates());
      }
      if (pageOk('kyc-requests') && this.hasPermission('kyc')) {
        tasks.push(this.loadKycRequests());
      }
      if (pageOk('support') && this.hasPermission('support')) {
        tasks.push(this.loadSupportThreads());
      }
      if (pageOk('revenue') && this.hasPermission('revenue')) {
        tasks.push(this.loadRevenueDashboard());
      }
      return Promise.allSettled(tasks);
    },

    renderWithdrawalRatesPreview(preview) {
      const el = $('withdrawalRatesPreview');
      if (!el) return;
      const p = preview || {};
      const crypto = p.usdt_crypto || {};
      const bank = p.usdt_to_mmk || {};
      const mmk = p.mmk_bank || {};
      el.className = 'sa-preview-grid';
      el.innerHTML =
        '<div class="sa-preview-item">' +
          '<strong>USDT TRC20 · ' + (p.sample_usdt_amount || 100) + ' USDT</strong>' +
          '<span>Fee ' + this.esc(String(crypto.fee_usdt ?? '—')) +
          ' → ' + this.esc(String(crypto.net_usdt ?? '—')) + ' USDT net to wallet</span>' +
        '</div>';
    },

    async loadWithdrawalRates() {
      if (!this.hasPermission('withdrawal_rates_read')) return;
      const out = $('withdrawalRatesOut');
      const preview = $('withdrawalRatesPreview');
      if (preview && !preview.dataset.loaded) {
        preview.innerHTML = '<p class="hint" style="margin:0">Loading rates…</p>';
      }
      try {
        const data = await this.api('GET', '/api/admin/withdrawal-rates');
        const r = data.rates || {};
        if ($('wrExchangeRate')) $('wrExchangeRate').value = r.mmk_to_usd_rate ?? '';
        if ($('wrEffectiveDate')) {
          $('wrEffectiveDate').value = r.rate_effective_date || new Date().toISOString().slice(0, 10);
        }
        if ($('wrFeeMode')) $('wrFeeMode').value = r.withdrawal_service_fee_mode || r.payment_service_fee_mode || 'max_percent_or_min';
        if ($('wrFeePercent')) $('wrFeePercent').value = r.withdrawal_service_fee_percent ?? r.payment_service_fee_percent ?? '';
        if ($('wrFeeMinUsdt')) $('wrFeeMinUsdt').value = r.withdrawal_service_fee_minimum_usdt ?? r.payment_service_fee_minimum_usdt ?? '';
        if ($('wrMinUsdt')) $('wrMinUsdt').value = r.minimum_usdt_withdrawal ?? '';
        if ($('wrMinMmk')) $('wrMinMmk').value = r.minimum_mmk_withdrawal ?? '';
        this.renderWithdrawalRatesPreview(data.preview);
        if (preview) preview.dataset.loaded = '1';
        if (data.current_rate) {
          this.updateRateBadge(data.current_rate);
        } else if (r.mmk_to_usd_rate != null) {
          this.updateRateBadge({
            mmk_to_usd_rate: r.mmk_to_usd_rate,
            effective_date: r.rate_effective_date,
          });
        }
        if (out) {
          out.textContent = JSON.stringify({
            mmk_to_usd_rate: r.mmk_to_usd_rate,
            withdrawal_service_fee_mode: r.withdrawal_service_fee_mode || r.payment_service_fee_mode,
            withdrawal_service_fee_percent: r.withdrawal_service_fee_percent ?? r.payment_service_fee_percent,
            withdrawal_service_fee_minimum_usdt: r.withdrawal_service_fee_minimum_usdt ?? r.payment_service_fee_minimum_usdt,
            minimum_usdt_withdrawal: r.minimum_usdt_withdrawal,
            minimum_mmk_withdrawal: r.minimum_mmk_withdrawal,
            fee_rule: r.fee_rule,
            can_write: data.can_write,
          }, null, 2);
        }
        const form = $('withdrawalRatesForm');
        if (form) {
          const canWrite = data.can_write !== false && this.hasPermission('withdrawal_rates_write');
          form.querySelectorAll('input, select, textarea, button[type="submit"]').forEach((input) => {
            input.disabled = !canWrite;
          });
        }
      } catch (err) {
        if (out) out.textContent = err.message || 'Failed to load withdrawal rates';
        if (preview) {
          preview.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message || 'Failed to load rates') + '</p>';
          delete preview.dataset.loaded;
        }
        const badge = $('adminCurrentRateBadge');
        if (badge && /loading/i.test(badge.textContent || '')) {
          badge.textContent = typeof t === 'function'
            ? `${t('current_rate')}: unavailable`
            : 'Current Rate: unavailable';
        }
      }
    },

    async saveWithdrawalRates() {
      // Editing moved to Rates & Fees. Keep method for compatibility.
      return this.loadWithdrawalRates();
    },

    async loadAdmins() {
      const el = $('adminsTable');
      if (!el || !this.hasPermission('manage_admins')) return;
      el.innerHTML = '<p class="hint">Loading admins…</p>';
      try {
        const data = await this.api('GET', '/api/admin/admins');
        const admins = data.admins || [];
        const labels = data.role_labels || this.roleLabels || {};
        if (data.role_labels) this.roleLabels = data.role_labels;
        if (!admins.length) {
          el.innerHTML = '<p class="hint">No admin accounts yet.</p>';
          return;
        }
        el.innerHTML =
          '<table class="data-table"><thead><tr>' +
          '<th>ID</th><th>Name</th><th>Email</th><th>Role</th><th>Password</th><th>Actions</th>' +
          '</tr></thead><tbody>' +
          admins.map((a) => {
            const roleOpts = (data.roles || ['super_admin', 'finance_admin', 'support_admin']).map((r) =>
              '<option value="' + this.esc(r) + '"' + (r === a.admin_role ? ' selected' : '') + '>' +
              this.esc(labels[r] || r) + '</option>'
            ).join('');
            return (
              '<tr data-admin-id="' + a.id + '">' +
              '<td>' + a.id + '</td>' +
              '<td>' + this.esc(a.name || '—') + '</td>' +
              '<td>' + this.esc(a.email || '—') + '</td>' +
              '<td><select class="admin-role-select" data-id="' + a.id + '">' + roleOpts + '</select></td>' +
              '<td><input type="password" class="admin-pass-input" data-id="' + a.id + '" placeholder="New password" minlength="6" style="max-width:140px" /></td>' +
              '<td class="actions-cell">' +
              '<button type="button" class="btn btn-sm btn-secondary" data-action="save-admin" data-id="' + a.id + '">Save</button>' +
              '<button type="button" class="btn btn-sm btn-reject" data-action="remove-admin" data-id="' + a.id + '">Remove</button>' +
              '</td></tr>'
            );
          }).join('') +
          '</tbody></table>';

        el.querySelectorAll('[data-action="save-admin"]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const id = btn.getAttribute('data-id');
            const row = el.querySelector('tr[data-admin-id="' + id + '"]');
            const role = row?.querySelector('.admin-role-select')?.value;
            const password = row?.querySelector('.admin-pass-input')?.value || '';
            const body = { role };
            if (password) body.password = password;
            try {
              await this.api('PUT', '/api/admin/admins/' + id, body);
              this.showAdminToast('Admin updated', 'ok');
              this.loadAdmins();
            } catch (err) {
              this.showAdminToast(err.message || 'Update failed', 'error');
            }
          });
        });

        el.querySelectorAll('[data-action="remove-admin"]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const id = btn.getAttribute('data-id');
            if (!confirm('Remove admin access for user #' + id + '?')) return;
            try {
              await this.api('DELETE', '/api/admin/admins/' + id);
              this.showAdminToast('Admin removed', 'ok');
              this.loadAdmins();
            } catch (err) {
              this.showAdminToast(err.message || 'Remove failed', 'error');
            }
          });
        });
      } catch (err) {
        el.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async loadPricingSettings() {
      try {
        const data = await this.api('GET', '/api/admin/settings');
        this.pricingSettings = data.pricing || null;
        this.updateRateBadge(data.current_rate);
      } catch (_) {
        this.pricingSettings = {
          card_issuance_fee_usd: 5,
          minimum_initial_deposit_usd: 10,
          mmk_to_usd_rate: 4500,
        };
      }
    },

    updateRateBadge(currentRate) {
      const badge = $('adminCurrentRateBadge');
      if (!badge) return;

      const p = { ...(currentRate || {}), ...(this.pricingSettings || {}) };
      const pct = Number(
        p.withdrawal_service_fee_percent
        ?? p.payment_service_fee_percent
        ?? 0
      );
      const minFee = Number(p.withdrawal_service_fee_minimum_usdt ?? 0);
      const prefix = typeof t === 'function' ? t('current_rate') : 'Withdraw fee';
      if (!pct && !minFee) {
        badge.textContent = `${prefix}: TRC20 (see Rates & Fees)`;
        return;
      }
      badge.textContent = `${prefix}: ${pct}% TRC20 (min $${minFee.toFixed(2)} USDT)`;
    },

    todayDateInputValue() {
      return new Date().toISOString().slice(0, 10);
    },

    statusBadge(status) {
      const s = String(status || '').toUpperCase();
      const cls = {
        VERIFIED: 'ok', ACTIVE: 'ok', APPROVED: 'ok', COMPLETED: 'ok',
        SUBMITTED: 'warn', UNDER_REVIEW: 'warn', PENDING: 'warn', PROCESSING: 'warn',
        AWAITING_SCREENSHOT: 'warn', SUSPENDED: 'warn',
        FROZEN: 'muted',
        REJECTED: 'err', FAILED: 'err', CANCELLED: 'err', EXPIRED: 'err', TERMINATED: 'err',
      }[s] || 'muted';
      return '<span class="badge badge-' + cls + '">' + this.esc(status) + '</span>';
    },

    /** Deposit and withdrawal tables: Pending / Approved / Rejected. */
    financeStatusBadge(status) {
      const s = String(status || '').toUpperCase();
      const pending = ['SUBMITTED', 'UNDER_REVIEW', 'PENDING', 'PROCESSING', 'AWAITING_SCREENSHOT'];
      const approved = ['VERIFIED', 'APPROVED', 'COMPLETED'];
      const rejected = ['REJECTED', 'FAILED'];
      let label = status || '—';
      let cls = 'muted';
      if (pending.indexOf(s) !== -1) {
        label = 'Pending';
        cls = 'warn';
      } else if (approved.indexOf(s) !== -1) {
        label = 'Approved';
        cls = 'ok';
      } else if (rejected.indexOf(s) !== -1) {
        label = 'Rejected';
        cls = 'err';
      } else if (s === 'CANCELLED') {
        label = 'Cancelled';
        cls = 'err';
      }
      return '<span class="badge badge-' + cls + '">' + this.esc(label) + '</span>';
    },

    cardStatusBadge(status) {
      const label = String(status || 'UNKNOWN').toUpperCase();
      const cls = {
        ACTIVE: 'ok',
        SUSPENDED: 'warn',
        FROZEN: 'muted',
        TERMINATED: 'err',
        PENDING_ISSUANCE: 'warn',
      }[label] || 'muted';
      return '<span class="badge badge-' + cls + '">' + this.esc(label) + '</span>';
    },

    isValidKycDocumentSrc(src) {
      if (src == null) return false;
      const trimmed = String(src).trim();
      if (!trimmed) return false;
      const lower = trimmed.toLowerCase();
      const dummyValues = new Set([
        'null', 'undefined', 'none', 'n/a', 'na', 'dummy', 'mock',
        'placeholder', 'no image', 'no document', 'sample', 'test',
      ]);
      if (dummyValues.has(lower)) return false;
      if (lower.startsWith('data:image/')) return true;
      // Absolute http(s) URLs are accepted; normalize upgrades insecure ones.
      if (/^https?:\/\//i.test(trimmed)) return true;
      if (trimmed.startsWith('/uploads/')) return true;
      if (trimmed.startsWith('uploads/')) return true;
      return false;
    },

    /** Prefer https:// (or relative/data) so admin HTTPS pages avoid mixed content. */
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

    normalizeKycDocumentUrl(src) {
      if (!this.isValidKycDocumentSrc(src)) return null;
      const trimmed = String(src).trim();
      if (trimmed.startsWith('data:')) return trimmed;
      if (/^https?:\/\//i.test(trimmed)) return this.preferHttpsMediaUrl(trimmed);
      return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    },

    openKycDocumentFromTable(submissionId, docType) {
      const cached = this.kycDocsBySubmissionId?.[submissionId];
      if (!cached) return;
      const docKey = docType === 'front' ? 'front' : docType === 'back' ? 'back' : 'selfie';
      const labelMap = { front: 'Front of ID', back: 'Back of ID', selfie: 'Selfie with ID' };
      this.openKycDocumentViewer({
        src: cached[docKey],
        label: labelMap[docKey] || 'KYC Document',
        userName: cached.userName,
      });
    },

    openKycDocumentViewer({ src, label, userName } = {}) {
      const modal = $('kycDocumentViewerModal');
      const titleEl = $('kycDocumentViewerTitle');
      const captionEl = $('kycDocumentViewerCaption');
      const imgEl = $('kycDocumentViewerImg');
      if (!modal || !imgEl) return;

      const resolvedUrl = this.normalizeKycDocumentUrl(src);
      const title = label || 'KYC Document';
      if (titleEl) {
        titleEl.textContent = userName ? `${title} — ${userName}` : title;
      }
      if (captionEl) {
        captionEl.textContent = resolvedUrl
          ? (resolvedUrl.startsWith('data:') ? `${title} (uploaded image)` : resolvedUrl)
          : '';
      }

      if (!resolvedUrl) {
        this.showKycDocumentPlaceholder('No document image attached');
      } else {
        this.hideKycDocumentPlaceholder();
        imgEl.alt = title;
        imgEl.src = resolvedUrl;
        imgEl.classList.remove('hidden');
      }

      modal.classList.remove('hidden');
      document.body.classList.add('sidebar-scroll-lock');
    },

    showKycDocumentPlaceholder(message) {
      const imgEl = $('kycDocumentViewerImg');
      const placeholder = $('kycDocumentViewerPlaceholder');
      const placeholderText = $('kycDocumentViewerPlaceholderText');
      if (imgEl) {
        imgEl.classList.add('hidden');
        imgEl.removeAttribute('src');
      }
      if (placeholderText) placeholderText.textContent = message || 'No document image attached';
      placeholder?.classList.remove('hidden');
    },

    hideKycDocumentPlaceholder() {
      $('kycDocumentViewerPlaceholder')?.classList.add('hidden');
    },

    closeKycDocumentViewer() {
      const modal = $('kycDocumentViewerModal');
      const imgEl = $('kycDocumentViewerImg');
      if (imgEl) {
        imgEl.classList.add('hidden');
        imgEl.removeAttribute('src');
      }
      this.hideKycDocumentPlaceholder();
      modal?.classList.add('hidden');
      document.body.classList.remove('sidebar-scroll-lock');
    },

    esc(text) {
      return String(text == null ? '' : text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/"/g, '&quot;');
    },

    renderProofCell(d) {
      const proofUrl = this.getDepositProofUrl(d);
      if (!proofUrl) return '';

      const src = this.esc(proofUrl);
      const caption = this.esc((d.ref_code || d.deposit_ref || 'Deposit') + ' · ' + (d.screenshot_original_name || 'Payment proof'));
      const type = this.getDepositProofType(d);

      if (type === 'video') {
        return '<button type="button" class="proof-thumb-btn" title="Preview video proof" data-src="' + src + '" data-caption="' + caption + '" data-type="video">' +
          '<video class="proof-thumb-video" src="' + src + '" muted preload="metadata" playsinline></video>' +
          '</button>';
      }

      return '<button type="button" class="proof-thumb-btn" title="Preview image proof" data-src="' + src + '" data-caption="' + caption + '" data-type="image">' +
        '<img src="' + src + '" alt="Proof" class="proof-thumb" />' +
        '</button>';
    },

    getDepositProofUrl(deposit) {
      if (!deposit) return null;
      const meta = deposit.metadata || {};
      return deposit.receiptUrl
        || deposit.receipt_url
        || deposit.proofUrl
        || deposit.proof_url
        || deposit.screenshot_url
        || deposit.screenshot_path
        || meta.receiptUrl
        || meta.receipt_url
        || meta.proofUrl
        || meta.proof_url
        || null;
    },

    getDepositProofType(deposit) {
      if (!deposit) return 'image';
      const url = this.getDepositProofUrl(deposit) || '';
      if (String(url).startsWith('data:video/')) return 'video';
      if (String(url).startsWith('data:image/')) return 'image';
      const mime = deposit.proof_mime_type || deposit.screenshot_mime_type || '';
      if (deposit.proof_type) return deposit.proof_type;
      if (String(mime).indexOf('video/') === 0) return 'video';
      if (/\.(mp4|webm|mov|avi)(\?|$)/i.test(url)) return 'video';
      return 'image';
    },

    isDepositPending(deposit) {
      return deposit && ['SUBMITTED', 'UNDER_REVIEW', 'PENDING'].indexOf(deposit.status) !== -1;
    },

    showDepositReceiptPlaceholder() {
      $('depositReceiptImg')?.classList.add('hidden');
      $('depositReceiptVideo')?.classList.add('hidden');
      const video = $('depositReceiptVideo');
      if (video) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
      $('depositReceiptPlaceholder')?.classList.remove('hidden');
    },

    hideDepositReceiptPlaceholder() {
      $('depositReceiptPlaceholder')?.classList.add('hidden');
    },

    openDepositReceiptModal(depositId) {
      const deposit = this.depositsById[depositId] || this.depositsById[parseInt(depositId, 10)];
      if (!deposit) return;

      console.log('Selected Deposit:', deposit);

      this.activeDepositReceiptId = deposit.id;
      const modal = $('depositReceiptReviewModal');
      const metaEl = $('depositReceiptMeta');
      const captionEl = $('depositReceiptCaption');
      const actionsEl = $('depositReceiptActions');
      const imgEl = $('depositReceiptImg');
      const videoEl = $('depositReceiptVideo');
      const titleEl = $('depositReceiptReviewTitle');
      const placeholderEl = $('depositReceiptPlaceholder');

      if (titleEl) {
        titleEl.textContent = 'Deposit Receipt — ' + (deposit.ref_code || ('#' + deposit.id));
      }

      if (metaEl) {
        const mmk = Number(deposit.amount_mmk || 0).toLocaleString();
        const usd = Number(deposit.amount_usd || 0).toFixed(2);
        const method = deposit.payment_method || 'KBZPay';
        metaEl.innerHTML =
          '<div><dt>User</dt><dd>' + this.userIdentityHtml(deposit) + '</dd></div>' +
          '<div><dt>Amount (MMK)</dt><dd>' + mmk + ' MMK</dd></div>' +
          '<div><dt>Amount (USD)</dt><dd>$' + usd + '</dd></div>' +
          '<div><dt>Payment Method</dt><dd>' + this.esc(method) + '</dd></div>' +
          '<div><dt>Status</dt><dd>' + this.esc(deposit.status || '—') + '</dd></div>';
      }

      const receiptUrl = this.getDepositProofUrl(deposit);
      const proofType = this.getDepositProofType(deposit);

      if (imgEl) {
        imgEl.classList.add('hidden');
        imgEl.removeAttribute('src');
      }
      if (videoEl) {
        videoEl.pause();
        videoEl.classList.add('hidden');
        videoEl.removeAttribute('src');
        videoEl.load();
      }

      if (receiptUrl && proofType === 'video') {
        this.hideDepositReceiptPlaceholder();
        if (videoEl) {
          videoEl.src = receiptUrl;
          videoEl.classList.remove('hidden');
        }
      } else if (receiptUrl) {
        this.hideDepositReceiptPlaceholder();
        if (imgEl) {
          imgEl.src = receiptUrl;
          imgEl.alt = 'Deposit Receipt';
          imgEl.style.maxWidth = '100%';
          imgEl.style.maxHeight = '400px';
          imgEl.style.objectFit = 'contain';
          imgEl.classList.remove('hidden');
        }
      } else {
        if (imgEl) {
          imgEl.classList.add('hidden');
          imgEl.removeAttribute('src');
        }
        if (videoEl) {
          videoEl.classList.add('hidden');
        }
        if (placeholderEl) {
          placeholderEl.classList.remove('hidden');
          const msg = placeholderEl.querySelector('p');
          if (msg) msg.textContent = 'No Receipt Attached';
        }
      }

      if (captionEl) {
        const fileName = deposit.screenshot_original_name || deposit.proof_original_name;
        captionEl.textContent = fileName
          ? 'Uploaded file: ' + fileName
          : (receiptUrl ? 'Transfer receipt' : '');
      }

      if (actionsEl) {
        if (this.isDepositPending(deposit)) {
          actionsEl.classList.remove('hidden');
        } else {
          actionsEl.classList.add('hidden');
        }
      }

      modal?.classList.remove('hidden');
      document.body.classList.add('sidebar-scroll-lock');
    },

    closeDepositReceiptModal() {
      this.activeDepositReceiptId = null;
      const modal = $('depositReceiptReviewModal');
      const imgEl = $('depositReceiptImg');
      const videoEl = $('depositReceiptVideo');
      if (imgEl) {
        imgEl.classList.add('hidden');
        imgEl.removeAttribute('src');
      }
      if (videoEl) {
        videoEl.pause();
        videoEl.classList.add('hidden');
        videoEl.removeAttribute('src');
        videoEl.load();
      }
      this.hideDepositReceiptPlaceholder();
      modal?.classList.add('hidden');
      document.body.classList.remove('sidebar-scroll-lock');
    },

    resolvePricing(record) {
      if (!record) return null;

      const p = record.pricing_breakdown || record.pricing;
      if (p && (p.total_usd_required != null || p.net_usd_to_card != null)) {
        const rate = p.mmk_to_usd_rate
          || (record.amount_usd > 0 ? Math.round(record.amount_mmk / record.amount_usd) : null)
          || (this.pricingSettings && this.pricingSettings.mmk_to_usd_rate)
          || 4500;
        if (p.net_usd_to_card != null || record.purpose === 'card_reload') {
          return {
            deposit_mmk: Number(p.deposit_mmk) || Number(record.amount_mmk) || 0,
            gross_usd: Number(p.gross_usd) || 0,
            reload_fee_usd: Number(p.reload_fee_usd) || 0,
            net_usd_to_card: Number(p.net_usd_to_card) || Number(record.amount_usd) || 0,
            mmk_to_usd_rate: rate,
            card_id: p.card_id || record.metadata?.card_id || null,
            card_label: p.card_label || record.metadata?.card_label || null,
          };
        }
        return {
          initial_load_usd: Number(p.initial_load_usd) || 0,
          issuance_fee_usd: Number(p.issuance_fee_usd) || 0,
          total_usd_required: Number(p.total_usd_required) || Number(record.amount_usd) || 0,
          total_mmk: Number(p.total_mmk) || Number(record.amount_mmk) || 0,
          mmk_to_usd_rate: rate,
          card_request_id: p.card_request_id || record.metadata?.card_request_id || null,
          is_wallet_topup: record.purpose !== 'card_issuance' && !p.issuance_fee_usd,
        };
      }

      const amountUsd = Number(record.amount_usd) || 0;
      const amountMmk = Number(record.amount_mmk) || 0;
      if (amountUsd <= 0 && amountMmk <= 0) return null;

      const rate = amountUsd > 0
        ? Math.round(amountMmk / amountUsd)
        : ((this.pricingSettings && this.pricingSettings.mmk_to_usd_rate) || 4500);
      const purpose = record.purpose || 'topup';
      const fee = (this.pricingSettings && this.pricingSettings.card_issuance_fee_usd) || 5;

      if (purpose === 'card_issuance') {
        return {
          initial_load_usd: Math.max(0, Math.round((amountUsd - fee) * 100) / 100),
          issuance_fee_usd: fee,
          total_usd_required: amountUsd,
          total_mmk: amountMmk,
          mmk_to_usd_rate: rate,
          card_request_id: record.metadata?.card_request_id || null,
          is_wallet_topup: false,
        };
      }

      return {
        initial_load_usd: amountUsd,
        issuance_fee_usd: 0,
        total_usd_required: amountUsd,
        total_mmk: amountMmk,
        mmk_to_usd_rate: rate,
        is_wallet_topup: true,
      };
    },

    renderPricingBreakdown(record) {
      const p = this.resolvePricing(record);
      if (!p) {
        return '<span class="hint">Amount pending</span>';
      }

      const rateStr = Number(p.mmk_to_usd_rate).toLocaleString();
      const purpose = record.purpose || 'topup';

      if (purpose === 'card_reload' || p.net_usd_to_card != null) {
        const cardLabel = p.card_label || record.metadata?.card_label || ('Card #' + (p.card_id || record.metadata?.card_id || '?'));
        const topUp = Number(p.top_up_usd || p.net_usd_to_card || record.amount_usd || 0).toFixed(2);
        const fee = Number(p.reload_fee_usd || 3.5).toFixed(2);
        const totalWallet = Number(p.total_wallet_usd || (parseFloat(topUp) + parseFloat(fee))).toFixed(2);
        const profit = Number(p.net_profit_usd || 2).toFixed(2);
        const walletMmk = Number(p.deposit_mmk || p.total_mmk || record.amount_mmk || 0).toLocaleString();
        return '<small class="pricing-breakdown-cell">Reload → ' + this.esc(cardLabel) +
          ': <strong>$' + topUp + '</strong> top-up + $' + fee + ' fee = $' + totalWallet +
          ' wallet (' + walletMmk + ' MMK) · $' + profit + ' net profit</small>';
      }

      const mmkStr = Number(p.total_mmk).toLocaleString();

      if (p.is_wallet_topup || (purpose !== 'card_issuance' && !p.issuance_fee_usd)) {
        return '<small class="pricing-breakdown-cell">Wallet top-up: $' +
          p.total_usd_required.toFixed(2) + ' (' + mmkStr + ' MMK @ ' + rateStr + ' rate)</small>';
      }

      return '<small class="pricing-breakdown-cell">Card Fee: $' +
        p.issuance_fee_usd.toFixed(2) + ' + Deposit: $' +
        p.initial_load_usd.toFixed(2) + ' = Total: $' +
        p.total_usd_required.toFixed(2) + ' (' + mmkStr + ' MMK @ ' + rateStr + ' rate)</small>';
    },

    renderDepositRefCell(record) {
      const ref = record.ref_code || record.deposit_ref;
      const proofUrl = record.proof_url || record.screenshot_url || record.screenshot_path
        || (record.deposit && (record.deposit.proof_url || record.deposit.screenshot_path));
      const proofRecord = proofUrl ? (record.deposit || record) : null;
      const txn = record.kpay_transaction_id || record.txn_id
        || (record.deposit && (record.deposit.kpay_transaction_id || record.deposit.txn_id));

      let html = '';

      if (ref) {
        html += '<code class="deposit-ref-code">' + this.esc(ref) + '</code>';
      } else if (txn) {
        html += '<small>Txn: ' + this.esc(txn) + '</small>';
      }

      if (proofRecord && proofUrl) {
        html += '<div class="deposit-ref-proof">' + this.renderProofCell(proofRecord) + '</div>';
      } else if (!ref && !txn) {
        return '<span class="hint">Awaiting payment</span>';
      }

      return html || '<span class="hint">Awaiting payment</span>';
    },

    fillIssueCardForm(payload) {
      if (!payload?.card_id) return;
      const card = this.issuedCardsById[payload.card_id] || this.pendingCardsById[payload.card_id];
      if (card && !this.isPendingCardRecord(card)) {
        this.openEditCardForm(card);
        return;
      }
      this.openIssueCardModal(payload.card_id, payload);
    },

    isPendingCardRecord(card) {
      if (!card) return false;
      const status = String(card.status || '').toLowerCase();
      const num = String(card.card_number || '').trim();
      return status === 'pending' || num.startsWith('PENDING-');
    },

    showAdminToast(message, type = 'ok') {
      const el = $('adminToast');
      if (!el) return;
      window.EisyComponents?.toast?.syncToastViewportInsets?.();
      el.className = `auth-toast ${type === 'error' ? 'err' : 'ok'}`;
      el.textContent = message;
      el.classList.remove('hidden');
      clearTimeout(this._adminToastTimer);
      this._adminToastTimer = setTimeout(() => el.classList.add('hidden'), 4500);
    },

    setIssueCardFormEditMode(isEdit) {
      this.cardFormEditMode = Boolean(isEdit);
      const submitBtn = $('issueCardAdminSubmit');
      const title = $('issueCardFormTitle');
      const cardIdField = $('acCardId');
      if (submitBtn) {
        submitBtn.textContent = isEdit
          ? (typeof t === 'function' ? t('save_changes_update') : 'Save Changes / Update Card')
          : (typeof t === 'function' ? t('btn_issue_card') : 'Issue Card');
      }
      if (title) {
        title.textContent = isEdit
          ? (typeof t === 'function' ? t('save_changes_update') : 'Update Virtual Card')
          : (typeof t === 'function' ? t('issue_update_card') : 'Issue / Update Card');
      }
      if (cardIdField) cardIdField.readOnly = isEdit;
    },

    openEditCardForm(card) {
      if (!card) return;
      if ($('acUserId')) $('acUserId').value = card.user_id || '';
      if ($('acCardId')) $('acCardId').value = card.id || '';
      if ($('acCardNumber')) $('acCardNumber').value = card.card_number || '';
      if ($('acExp')) $('acExp').value = card.exp_date || '';
      if ($('acCvv')) $('acCvv').value = card.cvv || '';
      if ($('acHolder')) $('acHolder').value = card.card_holder_name || '';
      if ($('acNotes')) $('acNotes').value = card.admin_notes || '';
      this.setIssueCardFormEditMode(true);
      $('issueCardAdminForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('acCardNumber')?.focus();
    },

    resetIssueCardAdminForm() {
      const form = $('issueCardAdminForm');
      if (form) form.reset();
      if ($('acCardId')) $('acCardId').readOnly = false;
      this.setIssueCardFormEditMode(false);
      const out = $('issueCardAdminOut');
      if (out) {
        out.textContent = '';
        out.classList.add('hidden');
      }
    },

    async submitIssueCardAdminForm() {
      const cardIdRaw = $('acCardId')?.value?.trim();
      const cardId = cardIdRaw ? parseInt(cardIdRaw, 10) : null;
      const isUpdate = this.cardFormEditMode && cardId;

      const payload = {
        user_id: parseInt($('acUserId').value, 10),
        card_id: cardId || undefined,
        card_number: ($('acCardNumber').value || '').trim(),
        exp_date: ($('acExp').value || '').trim(),
        cvv: ($('acCvv').value || '').trim(),
        card_holder_name: ($('acHolder').value || '').trim() || undefined,
        admin_notes: ($('acNotes').value || '').trim() || undefined,
      };

      try {
        const data = await this.api('POST', '/api/admin/cards/issue', payload);
        if (isUpdate) {
          this.showAdminToast(data.message || 'Card details updated successfully.');
        } else {
          this.showAdminToast(data.message || 'Card issued successfully.');
        }
        this.resetIssueCardAdminForm();
        await Promise.all([
          this.loadPendingCards(),
          this.loadIssuedCards(),
          this.loadUsers(),
        ]);
      } catch (err) {
        this.showAdminToast(err.message || 'Failed to save card', 'error');
      }
    },

    fillIssueCardFormFromDeposit(deposit) {
      const p = this.resolvePricing(deposit);
      const cardId = (p && p.card_request_id)
        || deposit.metadata?.card_request_id
        || deposit.pricing_breakdown?.card_request_id;

      if (!cardId) {
        this.switchTab('cards');
        return;
      }

      this.openIssueCardModal(cardId, {
        user_id: deposit.user_id,
        holder: deposit.name || deposit.card_holder_name || '',
        balance_usd: p ? p.initial_load_usd : deposit.amount_usd,
        note: 'Approved deposit ' + (deposit.ref_code || deposit.id),
      });
      this.switchTab('cards');
    },

    fillIssueCardFormFromCard(card) {
      const p = card.pricing || (card.deposit && this.resolvePricing(card.deposit));
      this.openIssueCardModal(card.id, {
        user_id: card.user_id,
        holder: card.card_holder_name || card.name || '',
        balance_usd: p ? p.initial_load_usd : null,
        note: card.deposit_ref
          ? 'Card request — deposit ' + card.deposit_ref
          : 'Pending card request #' + card.id,
      });
    },

    openIssueCardModal(cardId, preset) {
      const card = this.pendingCardsById[cardId];
      if (!card && !preset) return;

      const c = card || {};
      const p = c.pricing || preset?.pricing;
      const initialBalance = preset?.balance_usd ?? p?.initial_load_usd ?? c.pricing?.initial_load_usd ?? 0;

      if ($('issueModalCardId')) $('issueModalCardId').value = cardId;
      if ($('issueModalUserId')) $('issueModalUserId').value = c.user_id || preset?.user_id || '';
      if ($('issueModalCardNumber')) $('issueModalCardNumber').value = '';
      if ($('issueModalExp')) $('issueModalExp').value = '';
      if ($('issueModalCvv')) $('issueModalCvv').value = '';
      if ($('issueModalBalance')) $('issueModalBalance').value = Number(initialBalance || 0).toFixed(2);
      if ($('issueModalHolder')) {
        $('issueModalHolder').value = preset?.holder || c.card_holder_name || c.name || '';
      }
      if ($('issueModalNotes')) {
        $('issueModalNotes').value = preset?.note || '';
      }

      const meta = $('issueCardModalMeta');
      if (meta) {
        meta.innerHTML =
          '<strong>Request #' + cardId + '</strong> · User #' + this.esc(c.user_id || preset?.user_id) +
          '<br>' + this.esc(c.name || c.email || preset?.holder || '—') +
          (c.deposit_ref ? '<br>Deposit ref: <code>' + this.esc(c.deposit_ref) + '</code>' : '');
      }

      const title = $('issueCardModalTitle');
      if (title) title.textContent = 'Issue Virtual Card — Request #' + cardId;

      $('issueCardModal')?.classList.remove('hidden');
      document.body.classList.add('sidebar-scroll-lock');
      $('issueModalCardNumber')?.focus();
    },

    closeIssueCardModal() {
      $('issueCardModal')?.classList.add('hidden');
      document.body.classList.remove('sidebar-scroll-lock');
    },

    openBalanceAdjustModal({ userId = '', balanceUsdt = 0 } = {}) {
      const uid = String(userId || '').trim();
      const bal = Number(balanceUsdt || 0);
      if ($('adjUsdtUserId')) $('adjUsdtUserId').value = uid;
      if ($('adjAmountUsdt')) $('adjAmountUsdt').value = '';
      if ($('adjUsdtReason')) {
        $('adjUsdtReason').value = uid
          ? ('Manual USDT wallet adjustment for user #' + uid + ' (current: $' + bal.toFixed(2) + ' USDT)')
          : '';
      }
      const meta = $('balanceAdjustModalMeta');
      if (meta) {
        meta.textContent = uid
          ? ('User #' + uid + ' · Current balance: $' + bal.toFixed(2) + ' USDT')
          : 'Enter a user ID and USDT amount to credit or debit.';
      }
      const out = $('balanceAdjustOut');
      if (out) out.textContent = '';
      $('balanceAdjustModal')?.classList.remove('hidden');
      document.body.classList.add('sidebar-scroll-lock');
      ($('adjAmountUsdt') || $('adjUsdtUserId'))?.focus();
    },

    closeBalanceAdjustModal() {
      $('balanceAdjustModal')?.classList.add('hidden');
      document.body.classList.remove('sidebar-scroll-lock');
    },

    openWithdrawalProofModal({
      kind = 'mmk',
      id,
      source = null,
      queueKey = null,
      meta = '',
      defaultNote = 'Bank transfer completed',
    } = {}) {
      const resolvedSource = source
        || (kind === 'usdt' ? 'usdt_bank' : 'mmk_wallet');
      const resolvedQueueKey = queueKey || (resolvedSource + ':' + String(id != null ? id : ''));
      if ($('wdProofKind')) $('wdProofKind').value = kind;
      if ($('wdProofSource')) $('wdProofSource').value = resolvedSource;
      if ($('wdProofQueueKey')) $('wdProofQueueKey').value = resolvedQueueKey;
      if ($('wdProofId')) $('wdProofId').value = id != null ? String(id) : '';
      if ($('wdProofNote')) $('wdProofNote').value = defaultNote;
      if ($('wdProofFile')) $('wdProofFile').value = '';
      const metaEl = $('withdrawalProofModalMeta');
      if (metaEl) metaEl.textContent = meta || 'Upload the bank/KPay/WavePay payment slip to attach and email to the user.';
      const title = $('withdrawalProofModalTitle');
      if (title) {
        title.textContent = resolvedSource === 'usdt_bank'
          ? 'Complete USDT→MMK bank payout'
          : 'Complete MMK bank withdrawal';
      }
      const out = $('withdrawalProofOut');
      if (out) out.textContent = '';
      $('withdrawalProofModal')?.classList.remove('hidden');
      document.body.classList.add('sidebar-scroll-lock');
      $('wdProofNote')?.focus();
    },

    closeWithdrawalProofModal() {
      $('withdrawalProofModal')?.classList.add('hidden');
      document.body.classList.remove('sidebar-scroll-lock');
      this._wdProofTriggerBtn = null;
    },

    async submitWithdrawalProofModal() {
      const kind = ($('wdProofKind')?.value || 'mmk').toLowerCase();
      const source = ($('wdProofSource')?.value || (kind === 'usdt' ? 'usdt_bank' : 'mmk_wallet')).toLowerCase();
      const queueKey = $('wdProofQueueKey')?.value || (source + ':' + ($('wdProofId')?.value || ''));
      const wdId = $('wdProofId')?.value || '';
      if (!wdId) return;

      const note = String($('wdProofNote')?.value || '').trim() || 'Bank transfer completed';
      const fileInput = $('wdProofFile');
      const file = fileInput && fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;

      const formData = new FormData();
      formData.append('admin_note', note);
      formData.append('source', source);
      formData.append('queue_key', queueKey);
      if (file) formData.append('proof', file, file.name);

      const submitBtn = $('wdProofSubmitBtn');
      const prevLabel = submitBtn ? submitBtn.textContent : '';
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Completing…';
      }
      const out = $('withdrawalProofOut');
      if (out) out.textContent = 'Uploading…';

      try {
        // Always use the unified MMK bank payout endpoint so WB-* and WM-* both
        // resolve against the correct table via `source` / `queue_key`.
        const path = '/api/admin/withdrawals/mmk/' + encodeURIComponent(wdId) + '/complete';
        const data = await this.apiFormData('POST', path, formData);
        const emailInfo = data.proof_email || data.withdrawal?.proof_email;
        let msg = data.message || 'Withdrawal completed';
        if (emailInfo?.sent) msg += ' — proof emailed to user';
        else if (file && emailInfo && emailInfo.sent === false) {
          msg += ' — proof saved (email not sent: ' + (emailInfo.reason || 'unavailable') + ')';
        } else if (file) {
          msg += ' — proof attached';
        }
        if (out) out.textContent = msg;
        alert(msg);
        this.closeWithdrawalProofModal();
        await Promise.all([
          this.loadUsdtWithdrawals(),
          this.loadUsers(),
          this.loadTransactions(),
        ]);
      } catch (err) {
        if (out) out.textContent = err.message || 'Failed to complete withdrawal';
        alert(err.message || 'Failed to complete withdrawal');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = prevLabel || 'Complete & send proof';
        }
        if (this._wdProofTriggerBtn) {
          this._wdProofTriggerBtn.disabled = false;
        }
      }
    },

    normalizeCardNumberInput(raw) {
      return String(raw || '').replace(/\D/g, '').slice(0, 16);
    },

    formatCardNumberDisplay(digits) {
      return digits.replace(/(\d{4})(?=\d)/g, '$1 ').trim();
    },

    async submitIssueCardModal() {
      const cardId = parseInt($('issueModalCardId')?.value, 10);
      if (!cardId) return;

      const digits = this.normalizeCardNumberInput($('issueModalCardNumber')?.value);
      if (digits.length !== 16) {
        alert('Card number must be exactly 16 digits');
        return;
      }

      const exp = ($('issueModalExp')?.value || '').trim();
      if (!/^\d{2}\/\d{2}$/.test(exp)) {
        alert('Expiry must be in MM/YY format');
        return;
      }

      const cvv = ($('issueModalCvv')?.value || '').trim();
      if (!/^\d{3,4}$/.test(cvv)) {
        alert('CVV must be 3 or 4 digits');
        return;
      }

      const balance = parseFloat($('issueModalBalance')?.value);
      if (!Number.isFinite(balance) || balance < 0) {
        alert('Enter a valid initial balance');
        return;
      }

      try {
        const data = await this.api('POST', '/api/admin/cards/' + cardId + '/approve', {
          card_number: this.formatCardNumberDisplay(digits),
          exp_date: exp,
          cvv,
          balance_usd: balance,
          card_holder_name: $('issueModalHolder')?.value.trim() || undefined,
          admin_notes: $('issueModalNotes')?.value.trim() || 'Card issued manually by admin',
        });

        this.closeIssueCardModal();
        await Promise.all([
          this.loadPendingCards(),
          this.loadIssuedCards(),
          this.loadDeposits(),
          this.loadTransactions(),
          this.loadUsers(),
        ]);

        alert(data.message || ('Card activated — ending ' + (data.card?.last4 || digits.slice(-4))));
      } catch (err) {
        alert(err.message || 'Failed to issue card');
      }
    },

    async approvePendingCard(cardId) {
      const card = this.pendingCardsById[cardId];
      if (!card) {
        console.warn('[Admin] approvePendingCard: unknown card id', cardId);
        return;
      }

      const note = prompt('Admin note (optional):', 'Card approved by admin');
      if (note === null) return;

      try {
        console.log('[Admin] Approving pending card request', cardId, {
          user_id: card.user_id,
          deposit_id: card.deposit_id,
          deposit_status: card.deposit_status,
        });

        const data = await this.api('POST', '/api/admin/cards/' + cardId + '/approve', {
          admin_notes: note || 'Card approved by admin',
        });

        console.log('[Admin] Card approval success:', data.card?.id, 'status=', data.card?.status);

        await Promise.all([
          this.loadPendingCards(),
          this.loadIssuedCards(),
          this.loadPendingReloads(),
          this.loadDeposits(),
          this.loadTransactions(),
          this.loadUsers(),
        ]);

        alert('Card activated successfully' + (data.card?.last4 ? ' — ending ' + data.card.last4 : ''));
      } catch (err) {
        console.error('[Admin] approvePendingCard error:', err);
        alert(err.message || 'Failed to approve card');
      }
    },

    async rejectPendingCard(cardId) {
      const card = this.pendingCardsById[cardId];
      if (!card) return;

      const note = prompt('Rejection reason (optional):') || 'Card request rejected by admin';
      try {
        if (card.deposit_id) {
          await this.api('POST', '/api/admin/deposits/' + card.deposit_id + '/review', {
            action: 'reject',
            admin_note: note,
            rejection_reason: note,
          });
        }
        await this.loadPendingCards();
        await this.loadDeposits();
        alert('Card request rejected' + (card.deposit_id ? ' and linked deposit rejected' : ''));
      } catch (err) {
        alert(err.message);
      }
    },

    async approvePendingReload(reloadId) {
      const reload = this.pendingReloadsById[reloadId];
      if (!reload) return;

      const note = prompt('Admin note (optional):', 'Card reload approved by admin');
      if (note === null) return;

      try {
        const data = await this.api('POST', '/api/admin/reloads/' + reloadId + '/approve', {
          admin_note: note || 'Card reload approved by admin',
        });

        await Promise.all([
          this.loadPendingReloads(),
          this.loadTransactions(),
          this.loadUsers(),
        ]);

        alert(data.message || 'Card reload completed — card balance updated and fee profit logged');
      } catch (err) {
        alert(err.message || 'Failed to approve reload');
      }
    },

    async rejectPendingReload(reloadId) {
      const reload = this.pendingReloadsById[reloadId];
      if (!reload) return;

      const note = prompt('Rejection reason (optional):') || 'Card reload rejected by admin';
      try {
        const data = await this.api('POST', '/api/admin/reloads/' + reloadId + '/reject', {
          rejection_reason: note,
          admin_note: note,
        });

        await Promise.all([
          this.loadPendingReloads(),
          this.loadTransactions(),
          this.loadUsers(),
        ]);

        alert(data.message || 'Card reload rejected — wallet refunded');
      } catch (err) {
        alert(err.message || 'Failed to reject reload');
      }
    },

    async loadPendingReloads() {
      const table = $('pendingReloadsTable');
      if (!table) return;

      try {
        let reloads = null;
        if (window.SupabaseBridge?.isReady()) {
          reloads = await window.SupabaseBridge.fetchAdminPendingReloads();
        }
        if (!reloads) {
          const data = await this.api('GET', '/api/admin/reloads/pending');
          reloads = Array.isArray(data.reloads) ? data.reloads : [];
        }
        this.pendingReloadsById = {};
        reloads.forEach((r) => { this.pendingReloadsById[r.id] = r; });

        if (!reloads.length) {
          table.innerHTML = '<p class="hint">No pending card reload requests.</p>';
          return;
        }

        table.innerHTML =
          '<table class="data-table">' +
            '<thead><tr>' +
              '<th>ID</th><th>User ID</th><th>Card Last 4</th><th>Top-Up (USD)</th><th>Fee Profit</th><th>Wallet Deducted</th><th>Requested</th><th>Actions</th>' +
            '</tr></thead>' +
            '<tbody>' +
            reloads.map((r) =>
              '<tr>' +
                '<td>' + r.id + '</td>' +
                '<td>' + this.userIdentityHtml(r) + '</td>' +
                '<td><code>**** ' + this.esc(r.card_last4 || '????') + '</code></td>' +
                '<td><strong>$' + Number(r.top_up_amount_usd || r.net_usd_to_card || 0).toFixed(2) + '</strong></td>' +
                '<td>$' + Number(r.fee_profit_usd || r.reload_fee_usd || 0).toFixed(2) + '</td>' +
                '<td>' + this.esc(r.wallet_deducted_display || '—') + '</td>' +
                '<td>' + this.esc(r.created_at || '—') + '</td>' +
                '<td class="actions-cell">' +
                  '<button type="button" class="btn btn-sm btn-approve" data-action="approve-reload" data-id="' + r.id + '">Approve Reload</button>' +
                  '<button type="button" class="btn btn-sm btn-reject" data-action="reject-reload" data-id="' + r.id + '">Reject Reload</button>' +
                '</td>' +
              '</tr>'
            ).join('') +
            '</tbody>' +
          '</table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async loadKycRequests() {
      const table = $('kycRequestsTable');
      if (!table) return;
      table.innerHTML = '<p class="hint">Loading KYC requests…</p>';
      try {
        const status = $('kycStatusFilter')?.value || 'PENDING_REVIEW';
        const qs = status ? `?status=${encodeURIComponent(status)}` : '';
        const data = await this.api('GET', '/api/admin/kyc-requests' + qs);
        const rows = data.submissions || [];
        this.kycDocsBySubmissionId = {};
        if (!rows.length) {
          table.innerHTML = '<p class="hint">No KYC submissions found.</p>';
          return;
        }
        rows.forEach((s) => {
          this.kycDocsBySubmissionId[s.id] = {
            front: s.front_photo_path || s.frontPhotoUrl,
            back: s.back_photo_path || s.backPhotoUrl,
            selfie: s.selfie_photo_path || s.selfieUrl,
            userName: s.full_name,
          };
        });
        table.innerHTML =
          '<table class="data-table">' +
          '<thead><tr><th>ID</th><th>User</th><th>Name</th><th>ID Type</th><th>ID Number</th><th>Documents</th><th>Status</th><th>Actions</th></tr></thead>' +
          '<tbody>' +
          rows.map((s) => {
            const docButtons = [
              ['front', 'Front'],
              ['back', 'Back'],
              ['selfie', 'Selfie'],
            ].map(([doc, label]) =>
              `<button type="button" class="btn btn-sm btn-secondary" data-kyc-view data-submission-id="${s.id}" data-doc="${doc}">${label}</button>`
            ).join(' ');
            const actions = s.status === 'PENDING_REVIEW'
              ? `<button type="button" class="btn btn-sm btn-approve" data-kyc-approve data-id="${s.id}">Approve</button> ` +
                `<button type="button" class="btn btn-sm btn-reject" data-kyc-reject data-id="${s.id}">Reject</button>`
              : '<small class="hint">' + this.esc(s.rejection_reason || s.reviewed_at || '—') + '</small>';
            return '<tr>' +
              '<td>' + s.id + '</td>' +
              '<td>' + this.userIdentityHtml(s) + '</td>' +
              '<td>' + this.esc(s.full_name) + '</td>' +
              '<td>' + this.esc(s.id_type) + '</td>' +
              '<td>' + this.esc(s.id_number) + '</td>' +
              '<td style="white-space:nowrap">' + docButtons + '</td>' +
              '<td><span class="badge ' + (s.status === 'VERIFIED' ? 'badge-ok' : s.status === 'REJECTED' ? 'badge-muted' : '') + '">' + this.esc(s.status) + '</span></td>' +
              '<td class="actions-cell">' + actions + '</td>' +
              '</tr>';
          }).join('') +
          '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async approveKycRequest(id) {
      if (!confirm('Approve this KYC submission? Identity will be marked verified.')) return;
      try {
        const data = await this.api('POST', '/api/admin/kyc-requests/' + id + '/approve', {});
        alert(data.message || 'KYC approved');
        await this.loadKycRequests();
      } catch (err) {
        alert(err.message || 'Failed to approve KYC');
      }
    },

    async rejectKycRequest(id) {
      const reason = prompt('Rejection reason (shown to user):');
      if (!reason?.trim()) return;
      try {
        const data = await this.api('POST', '/api/admin/kyc-requests/' + id + '/reject', {
          rejection_reason: reason.trim(),
        });
        alert(data.message || 'KYC rejected');
        await this.loadKycRequests();
      } catch (err) {
        alert(err.message || 'Failed to reject KYC');
      }
    },

    p2pOrderBucket(order) {
      if (order && (order.is_disputed || String(order.dispute_status || '') === 'open')) return 'dispute';
      const s = String(order && order.status || '').toLowerCase();
      if (['released', 'completed', 'completed_by_admin'].indexOf(s) !== -1) return 'completed';
      if (['rejected', 'cancelled', 'cancelled_by_admin', 'expired', 'auto_cancelled'].indexOf(s) !== -1) return 'closed';
      return 'pending';
    },

    p2pBucketBadge(bucket) {
      const map = {
        dispute: ['err', 'Dispute'],
        pending: ['warn', 'Pending'],
        completed: ['ok', 'Completed'],
        closed: ['muted', 'Closed'],
      };
      const pair = map[bucket] || ['muted', bucket || '—'];
      return '<span class="badge badge-' + pair[0] + '">' + this.esc(pair[1]) + '</span>';
    },

    applyP2pTrackFilter() {
      const bucket = ($('p2pTrackFilter') && $('p2pTrackFilter').value) || 'dispute';
      const setShown = (id, on) => {
        const el = $(id);
        if (!el) return;
        el.classList.toggle('hidden', !on);
      };
      setShown('p2pDisputesBlock', bucket === 'dispute' || bucket === 'all');
      setShown('p2pPendingBlock', bucket === 'pending' || bucket === 'all');
      setShown('p2pTrackerWrap', bucket === 'completed' || bucket === 'all');
      const tasks = [];
      if (bucket === 'dispute' || bucket === 'all') tasks.push(this.loadP2pDisputes());
      if (bucket === 'pending' || bucket === 'all') {
        tasks.push(this.loadP2pBuyOrders(), this.loadP2pSellOrders());
      }
      if (bucket === 'completed' || bucket === 'all') tasks.push(this.loadP2pTracker());
      return Promise.all(tasks);
    },

    async loadP2pTracker() {
      const table = $('p2pTrackerTable');
      if (!table) return;
      const bucket = ($('p2pTrackFilter') && $('p2pTrackFilter').value) || 'all';
      try {
        const [buy, sell] = await Promise.all([
          this.api('GET', '/api/admin/p2p-buy-orders?status=all'),
          this.api('GET', '/api/admin/p2p-sell-orders?status=all'),
        ]);
        let rows = []
          .concat((buy.orders || []).map((o) => Object.assign({}, o, { order_type: 'buy' })))
          .concat((sell.orders || []).map((o) => Object.assign({}, o, { order_type: 'sell' })));
        rows = rows.map((o) => Object.assign({}, o, { bucket: this.p2pOrderBucket(o) }));
        if (bucket === 'completed') rows = rows.filter((o) => o.bucket === 'completed');
        if (!rows.length) {
          table.innerHTML = '<p class="hint">No P2P transactions in this status.</p>';
          return;
        }
        table.innerHTML =
          '<table class="data-table"><thead><tr>' +
            '<th>Ref</th><th>Type</th><th>User</th><th>Amount</th><th>Order status</th><th>Track</th><th>Actions</th>' +
          '</tr></thead><tbody>' +
          rows.map((o) => {
            const actions = o.bucket === 'dispute'
              ? ('<button type="button" class="btn btn-sm btn-approve" data-action="resolve-p2p-dispute-release" data-order-type="' + this.esc(o.order_type) + '" data-id="' + o.id + '">Release</button> ' +
                '<button type="button" class="btn btn-sm btn-reject" data-action="resolve-p2p-dispute-refund" data-order-type="' + this.esc(o.order_type) + '" data-id="' + o.id + '">Refund</button>')
              : '—';
            return '<tr>' +
              '<td><code>' + this.esc(o.ref_code || '') + '</code></td>' +
              '<td>' + this.esc(o.order_type === 'sell' ? 'Sell USDT' : 'Buy USDT') + '</td>' +
              '<td>' + this.userIdentityHtml(o) + '</td>' +
              '<td>$' + Number(o.amount_usdt || 0).toFixed(2) + '</td>' +
              '<td>' + this.esc(o.status || '—') + '</td>' +
              '<td>' + this.p2pBucketBadge(o.bucket) + '</td>' +
              '<td class="actions-cell">' + actions + '</td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async loadP2pDisputes() {
      const table = $('p2pDisputesTable');
      if (!table) return;
      try {
        const data = await this.api('GET', '/api/admin/p2p-disputes');
        const disputes = data.disputes || [];
        this._p2pDisputeByKey = {};
        if (!disputes.length) {
          table.innerHTML = '<p class="hint">No open P2P disputes.</p>';
          return;
        }
        table.innerHTML =
          '<table class="data-table">' +
          '<thead><tr><th>Ref</th><th>Type</th><th>User</th><th>Amount</th><th>Reason</th><th>Proof</th><th>Actions</th></tr></thead>' +
          '<tbody>' +
          disputes.map((d) => {
            const disputeKey = `${d.order_type}-${d.id}`;
            this._p2pDisputeByKey[disputeKey] = d;
            const hasPaymentProof = Boolean(d.payment_proof_path);
            const hasDisputeProof = Boolean(d.dispute_proof_path);
            const proof = (hasPaymentProof || hasDisputeProof)
              ? '<button type="button" class="btn btn-sm btn-secondary" data-action="review-p2p-dispute" data-dispute-key="' + this.esc(disputeKey) + '">Review Proof</button>'
              : '—';
            return '<tr>' +
              '<td><code>' + this.esc(d.ref_code) + '</code></td>' +
              '<td>' + this.esc(d.order_type === 'sell' ? 'Sell USDT' : 'Buy USDT') + '</td>' +
              '<td>' + this.userIdentityHtml(d) + '</td>' +
              '<td>$' + Number(d.amount_usdt).toFixed(2) + ' / ' + Math.round(Number(d.amount_mmk)).toLocaleString() + ' MMK</td>' +
              '<td>' + this.esc(d.dispute_reason || '—') + '</td>' +
              '<td>' + proof + '</td>' +
              '<td class="actions-cell">' +
                '<button type="button" class="btn btn-sm btn-approve" data-action="resolve-p2p-dispute-release" data-order-type="' + d.order_type + '" data-id="' + d.id + '">Release</button> ' +
                '<button type="button" class="btn btn-sm btn-reject" data-action="resolve-p2p-dispute-refund" data-order-type="' + d.order_type + '" data-id="' + d.id + '">Refund</button>' +
              '</td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    renderAdminP2pProofSection(title, proofPath, txRef) {
      if (!proofPath && !txRef) return '';
      const esc = (t) => this.esc(t);
      const isVideo = /\.(mp4|webm|mov|avi)(\?|$)/i.test(proofPath || '');
      const media = proofPath
        ? (isVideo
          ? `<button type="button" class="btn btn-sm btn-secondary" data-admin-proof-src="${esc(proofPath)}" data-admin-proof-type="video">View video proof</button>`
          : `<img src="${esc(proofPath)}" alt="${esc(title)}" style="max-width:100%;max-height:280px;cursor:pointer;border-radius:8px" data-admin-proof-src="${esc(proofPath)}" data-admin-proof-type="image">`)
        : '<p class="hint">No image attached</p>';
      const tx = txRef ? `<p class="hint" style="margin:0.35rem 0 0"><strong>TxRef:</strong> ${esc(txRef)}</p>` : '';
      return `<div class="p2p-dispute-proof-section"><h4>${esc(title)}</h4>${media}${tx}</div>`;
    },

    openP2pDisputeReviewModal(dispute) {
      const modal = $('p2pDisputeReviewModal');
      if (!modal || !dispute) return;
      $('p2pDisputeReviewTitle').textContent = `Dispute Review — ${dispute.ref_code}`;
      $('p2pDisputeReviewMeta').textContent =
        `${dispute.order_type === 'sell' ? 'Sell USDT' : 'Buy USDT'} · ${this.userIdentityText(dispute)} · $${Number(dispute.amount_usdt).toFixed(2)} USDT / ${Math.round(Number(dispute.amount_mmk)).toLocaleString()} MMK · ${dispute.dispute_reason || 'No reason provided'}`;

      const sections = [];
      if (dispute.payment_proof_path || dispute.payment_tx_ref) {
        sections.push(this.renderAdminP2pProofSection('Buyer Transfer Payment Proof', dispute.payment_proof_path, dispute.payment_tx_ref));
      }
      if (dispute.dispute_proof_path) {
        sections.push(this.renderAdminP2pProofSection('Dispute Evidence Upload', dispute.dispute_proof_path, null));
      }
      const container = $('p2pDisputeReviewProofSections');
      if (container) {
        container.innerHTML = sections.length
          ? sections.join('')
          : '<p class="hint">No proof images attached to this dispute.</p>';
        container.querySelectorAll('[data-admin-proof-src]').forEach((el) => {
          el.addEventListener('click', () => {
            this.openProofLightbox(el.dataset.adminProofSrc, 'P2P dispute proof', el.dataset.adminProofType || 'image');
          });
        });
      }
      modal.classList.remove('hidden');
    },

    closeP2pDisputeReviewModal() {
      $('p2pDisputeReviewModal')?.classList.add('hidden');
    },

    async resolveP2pDispute(orderType, id, resolution, triggerBtn) {
      const note = prompt('Admin note (optional):') || '';
      if (resolution === 'force_release' && !confirm('Force-release USDT to the buyer for this disputed order?')) return;
      if (resolution === 'refund' && !confirm('Refund escrow to the seller and reject this dispute?')) return;

      const prevLabel = triggerBtn?.textContent;
      if (triggerBtn) {
        triggerBtn.disabled = true;
        triggerBtn.textContent = 'Processing…';
      }

      try {
        const data = await this.api('POST', '/api/admin/p2p-disputes/' + orderType + '/' + id + '/resolve', {
          resolution,
          admin_note: note,
        });
        alert(data.message || (resolution === 'force_release'
          ? 'USDT Force Released to Buyer'
          : 'Dispute Rejected - Escrow Refunded to Seller'));
        await Promise.all([
          this.applyP2pTrackFilter(),
          this.loadUsers(),
          this.loadSettings(),
        ]);
      } catch (err) {
        alert(err.message || 'Failed to resolve dispute');
        if (triggerBtn) {
          triggerBtn.disabled = false;
          triggerBtn.textContent = prevLabel || (resolution === 'force_release' ? 'Release' : 'Refund');
        }
      }
    },

    async loadP2pBuyOrders() {
      const table = $('p2pBuyOrdersTable');
      if (!table) return;
      try {
        const data = await this.api('GET', '/api/admin/p2p-buy-orders?status=pending_seller_release');
        const orders = Array.isArray(data.orders) ? data.orders : [];
        if (!orders.length) {
          table.innerHTML = '<p class="hint">No P2P buy orders pending seller release.</p>';
          return;
        }
        table.innerHTML =
          '<table class="data-table">' +
          '<thead><tr>' +
          '<th>ID</th><th>Ref</th><th>User</th><th>Seller</th><th>Buyer Receives</th><th>Seller Fee</th><th>Seller Total</th><th>MMK</th><th>Payment</th><th>Proof</th><th>Status</th><th>Actions</th>' +
          '</tr></thead><tbody>' +
          orders.map((o) => {
            const fee = o.fee || {};
            const feePct = o.fee_percent_applied ?? fee.fee_percent ?? o.metadata?.fee_percent_applied ?? this.pricingSettings?.p2p_seller_fee_percent ?? 1;
            const buyerReceives = Number(o.amount_usdt);
            const feeAmt = o.platform_fee_usdt != null
              ? Number(o.platform_fee_usdt)
              : (fee.platform_fee_usdt ?? Math.round(buyerReceives * feePct) / 100);
            const sellerTotal = fee.seller_total_usdt ?? Math.round((buyerReceives + feeAmt) * 100) / 100;
            const proofPath = o.payment_proof_path || o.payment_proof_url || o.paymentProofUrl;
            const proofCell = proofPath
              ? '<button type="button" class="btn btn-sm btn-secondary" data-action="view-p2p-payment-proof" data-proof-src="' + this.esc(proofPath) + '" data-proof-type="image">View Proof</button>'
                + (o.payment_tx_ref ? '<div><small>Tx: ' + this.esc(o.payment_tx_ref) + '</small></div>' : '')
              : '—';
            return (
            '<tr>' +
            '<td>' + o.id + '</td>' +
            '<td><code>' + this.esc(o.ref_code) + '</code></td>' +
            '<td>' + this.userIdentityHtml(o) + '</td>' +
            '<td>' + this.esc(o.seller_name || ('#' + o.seller_id)) + '</td>' +
            '<td>$' + buyerReceives.toFixed(2) + '</td>' +
            '<td>$' + feeAmt.toFixed(2) + ' <small>(' + feePct + '%)</small></td>' +
            '<td>$' + sellerTotal.toFixed(2) + '</td>' +
            '<td>' + Math.round(Number(o.amount_mmk)).toLocaleString() + '</td>' +
            '<td>' + this.esc(o.payment_method) + '</td>' +
            '<td>' + proofCell + '</td>' +
            '<td><span class="badge badge-warn">Pending Release</span></td>' +
            '<td class="actions-cell">' +
              '<button type="button" class="btn btn-sm btn-approve" data-action="release-p2p-buy" data-id="' + o.id + '" title="Release ' + buyerReceives.toFixed(2) + ' USDT to buyer">Release USDT</button> ' +
              '<button type="button" class="btn btn-sm btn-reject" data-action="reject-p2p-buy" data-id="' + o.id + '">Reject</button>' +
            '</td>' +
            '</tr>'
            );
          }).join('') +
          '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async releaseP2pBuyOrder(id) {
      if (!confirm('Confirm MMK receipt and release full USDT amount to buyer? Platform fee will be charged separately to the seller.')) return;
      try {
        const data = await this.api('POST', '/api/admin/p2p-buy-orders/' + id + '/release', {
          admin_note: 'MMK receipt confirmed — USDT released',
        });
        alert(data.message || 'USDT released to user wallet');
        await this.loadP2pBuyOrders();
        await this.loadUsers();
        await this.loadSettings();
      } catch (err) {
        alert(err.message || 'Failed to release order');
      }
    },

    async rejectP2pBuyOrder(id) {
      const reason = prompt('Rejection reason (optional):') || 'MMK transfer not verified';
      try {
        await this.api('POST', '/api/admin/p2p-buy-orders/' + id + '/reject', {
          rejection_reason: reason,
        });
        alert('P2P buy order rejected');
        await this.loadP2pBuyOrders();
      } catch (err) {
        alert(err.message || 'Failed to reject order');
      }
    },

    async loadP2pSellOrders() {
      const table = $('p2pSellOrdersTable');
      if (!table) return;
      try {
        const data = await this.api('GET', '/api/admin/p2p-sell-orders?status=pending_merchant_mmk');
        const orders = Array.isArray(data.orders) ? data.orders : [];
        if (!orders.length) {
          table.innerHTML = '<p class="hint">No P2P sell orders with USDT in escrow.</p>';
          return;
        }
        table.innerHTML =
          '<table class="data-table">' +
          '<thead><tr>' +
          '<th>ID</th><th>Ref</th><th>User</th><th>Buyer</th><th>Escrow USDT</th><th>MMK Due</th><th>User Account</th><th>Status</th><th>Actions</th>' +
          '</tr></thead><tbody>' +
          orders.map((o) => {
            const acct = o.user_payment_account || {};
            const acctLabel = (acct.account_name || '') + ' / ' + (acct.account_number || '');
            return (
            '<tr>' +
            '<td>' + o.id + '</td>' +
            '<td><code>' + this.esc(o.ref_code) + '</code></td>' +
            '<td>' + this.userIdentityHtml(o) + '</td>' +
            '<td>' + this.esc(o.seller_name || ('#' + o.seller_id)) + '</td>' +
            '<td>$' + Number(o.amount_usdt).toFixed(2) + '</td>' +
            '<td>' + Math.round(Number(o.amount_mmk)).toLocaleString() + '</td>' +
            '<td><small>' + this.esc(acct.method || o.payment_method) + ': ' + this.esc(acctLabel) + '</small></td>' +
            '<td><span class="badge badge-warn">Escrowed</span></td>' +
            '<td class="actions-cell">' +
              '<button type="button" class="btn btn-sm btn-reject" data-action="reject-p2p-sell" data-id="' + o.id + '">Reject &amp; Refund</button>' +
            '</td>' +
            '</tr>'
            );
          }).join('') +
          '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async rejectP2pSellOrder(id) {
      const reason = prompt('Rejection reason (optional):') || 'Dispute — refunding escrow to user';
      if (!confirm('Reject this sell order and refund escrowed USDT to the user?')) return;
      try {
        await this.api('POST', '/api/admin/p2p-sell-orders/' + id + '/reject', {
          rejection_reason: reason,
        });
        alert('P2P sell order rejected — USDT escrow refunded');
        await this.loadP2pSellOrders();
        await this.loadUsers();
      } catch (err) {
        alert(err.message || 'Failed to reject sell order');
      }
    },

    renderMasterWalletStatus(wallet) {
      const w = wallet || {};
      const usdt = Number(w.usdt_balance || 0);
      const trx = Number(w.trx_balance || 0);
      const threshold = Number(w.trx_low_threshold != null ? w.trx_low_threshold : 30);
      const trxLow = w.trx_low != null ? Boolean(w.trx_low) : trx < threshold;
      const checked = w.checked_at
        ? new Date(w.checked_at).toLocaleString()
        : new Date().toLocaleString();

      const body =
        '<div class="sa-balance-row">' +
          '<div class="sa-balance">' +
            '<span class="sa-balance-label">USDT (TRC20)</span>' +
            '<div class="sa-balance-value usdt">' + usdt.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</div>' +
            '<div class="sa-balance-meta">Available for payouts</div>' +
          '</div>' +
          '<div class="sa-balance' + (trxLow ? ' is-warning' : '') + '">' +
            '<span class="sa-balance-label">TRX (gas)</span>' +
            '<div class="sa-balance-value trx' + (trxLow ? ' is-low' : '') + '">' +
              trx.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 }) +
            '</div>' +
            '<div class="sa-balance-meta">' + (trxLow ? 'Below ' + threshold + ' TRX reserve' : 'Reserve ≥ ' + threshold + ' TRX') + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="sa-wallet-footer">' +
          'Address <code>' + this.esc(w.address || '—') + '</code>' +
          '<br>Updated ' + this.esc(checked) +
        '</div>';

      const compact =
        '<div class="master-wallet-balance-grid">' +
          '<div class="master-wallet-stat"><span class="label">USDT</span>' +
            '<span class="value usdt">' + usdt.toFixed(2) + '</span></div>' +
          '<div class="master-wallet-stat' + (trxLow ? ' is-warning' : '') + '"><span class="label">TRX</span>' +
            '<span class="value trx' + (trxLow ? ' is-low' : '') + '">' + trx.toFixed(4) + '</span></div>' +
        '</div>' +
        '<div class="master-wallet-address"><code>' + this.esc(w.address || '—') + '</code>' +
          (trxLow ? '<br><span class="hint" style="color:#fbbf24">Low TRX — refill gas</span>' : '') +
        '</div>';

      const statusEl = $('masterWalletStatusBalance');
      if (statusEl) statusEl.innerHTML = body;
      const depositEl = $('masterWalletBalance');
      if (depositEl) depositEl.innerHTML = compact;

      const alertEl = $('masterWalletTrxAlert');
      if (alertEl) {
        if (trxLow) {
          alertEl.classList.remove('hidden');
          alertEl.innerHTML = '<strong>Low TRX</strong> — ' + trx.toFixed(4) +
            ' TRX is under the ' + threshold + ' TRX gas reserve. Refill before TRC20 withdrawals.';
        } else {
          alertEl.classList.add('hidden');
          alertEl.textContent = '';
        }
      }

      const badge = $('adminStatusBadge');
      if (badge && this.hasPermission('master_wallet')) {
        if (trxLow) {
          badge.textContent = 'Low TRX';
          badge.className = 'badge badge-warn';
        } else if (badge.textContent === 'Low TRX' || badge.textContent === 'Low TRX — refill') {
          const role = this.user?.role_label || this.user?.admin_role || 'Admin';
          badge.textContent = role;
          badge.className = 'badge badge-ok';
        }
      }
    },

    async checkMasterWalletBalance(opts = {}) {
      if (!this.hasPermission('master_wallet') && !opts.force) return;
      const targets = [$('masterWalletStatusBalance'), $('masterWalletBalance')].filter(Boolean);
      if (!targets.length) return;

      // Prevent overlapping refreshes from leaving the UI stuck on "Querying TRON…"
      if (this._masterWalletBalanceInFlight) {
        return this._masterWalletBalanceInFlight;
      }

      const buttons = Array.from(document.querySelectorAll('[data-master-wallet-refresh], #btnCheckMasterWallet'));
      const prev = buttons.map((b) => b.textContent);
      buttons.forEach((b) => { b.disabled = true; b.textContent = 'Refreshing…'; });
      targets.forEach((el) => {
        el.innerHTML = '<p class="hint" style="margin:0">Querying TRON…</p>';
      });

      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const CLIENT_TIMEOUT_MS = 20000;
      const timer = controller
        ? setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS)
        : null;

      this._masterWalletBalanceInFlight = (async () => {
        try {
          const res = await fetch('/api/admin/master-wallet-balance', {
            method: 'GET',
            headers: this.headers(),
            signal: controller ? controller.signal : undefined,
          });
          let data = {};
          try {
            data = await res.json();
          } catch (_) {
            data = {};
          }
          if (res.status === 401) {
            this.clearSession();
            this.showLogin();
            throw new Error(data.error || 'Admin session expired — please sign in again');
          }
          if (!res.ok) {
            throw new Error(data.error || res.statusText || ('HTTP ' + res.status));
          }
          this.renderMasterWalletStatus(data.wallet || {});
          if (opts.force) this.showAdminToast('Balances updated', 'ok');
        } catch (err) {
          const raw = err.name === 'AbortError'
            ? 'TRON balance request timed out — check MASTER_WALLET_ADDRESS / TRONGRID_API_KEY'
            : (err.message || 'Failed to load balances');
          const msg = this.esc(raw);
          targets.forEach((el) => {
            el.innerHTML = '<p class="hint" style="margin:0;color:#ef4444">' + msg + '</p>';
          });
          const alertEl = $('masterWalletTrxAlert');
          if (alertEl) {
            alertEl.classList.remove('hidden');
            alertEl.innerHTML = '<strong>Could not load wallet</strong> — ' + msg;
          }
        } finally {
          if (timer) clearTimeout(timer);
          buttons.forEach((b, i) => {
            b.disabled = false;
            b.textContent = prev[i] || 'Refresh';
          });
          this._masterWalletBalanceInFlight = null;
        }
      })();

      return this._masterWalletBalanceInFlight;
    },

    setTronSweepStatus(message, { error = false } = {}) {
      const targets = [$('masterWalletSweepStatus'), $('masterWalletSweepStatusPanel')].filter(Boolean);
      targets.forEach((el) => {
        el.textContent = message || '';
        el.style.whiteSpace = 'pre-line';
        el.style.color = error ? '#f87171' : '';
      });
    },

    setTronDepositScanStatus(message, { error = false } = {}) {
      const targets = [
        $('masterWalletDepositScanStatus'),
        $('masterWalletDepositScanStatusPanel'),
      ].filter(Boolean);
      targets.forEach((el) => {
        el.textContent = message || '';
        el.style.whiteSpace = 'pre-line';
        el.style.color = error ? '#f87171' : '';
      });
    },

    formatTronDepositScanSummary(data) {
      const scan = data.scan || data;
      const hd = scan.hd_deposits || {};
      const creditedTotal = Number(data.credited_total ?? scan.credited ?? 0);
      const orderCompleted = Number(scan.completed || 0);
      const hdCredited = Number(hd.credited || 0);
      const hdAddresses = Number(hd.addresses || 0);
      const orderChecked = Number(scan.checked || 0);
      const already = Number(hd.already_verified || 0);
      let line = 'Deposit credit scan finished';
      if (creditedTotal > 0) {
        line += ' — credited ' + creditedTotal + ' deposit(s)';
      } else {
        line += ' — no new credits';
      }
      const parts = [];
      if (orderChecked > 0) parts.push('orders checked ' + orderChecked + ', completed ' + orderCompleted);
      if (hdAddresses > 0) {
        parts.push('HD addresses ' + hdAddresses + ', HD credits ' + hdCredited);
      }
      if (already > 0) parts.push('already verified ' + already);
      if (parts.length) line += ' (' + parts.join('; ') + ')';
      return line;
    },

    async runTronDepositScan(opts = {}) {
      if (!this.hasPermission('master_wallet')) {
        this.showAdminToast('Master wallet permission required', 'error');
        return;
      }
      if (this._tronDepositScanInFlight) {
        this.showAdminToast('A deposit credit scan is already running', 'error');
        return;
      }

      let status = null;
      try {
        status = await this.api('GET', '/api/admin/scan-deposits');
      } catch (_) {
        status = null;
      }
      if (status?.in_flight) {
        this.showAdminToast('A deposit credit scan is already in progress on the server', 'error');
        return;
      }

      const confirmMsg = [
        'Trigger deposit credit scan?',
        '',
        'This checks TronGrid for confirmed USDT on pending orders and custodial HD addresses,',
        'then credits user wallet balances in the database.',
        '',
        'It does not move on-chain USDT (use Trigger Manual Sweep for that).',
      ].join('\n');
      if (!window.confirm(confirmMsg)) return;

      const buttons = Array.from(document.querySelectorAll('[data-tron-deposit-scan]'));
      const prevLabels = buttons.map((b) => b.textContent);
      buttons.forEach((b) => {
        b.disabled = true;
        b.textContent = 'Scanning…';
      });
      this.setTronDepositScanStatus('Deposit credit scan in progress…');
      this._tronDepositScanInFlight = true;

      try {
        const data = await this.api('POST', '/api/admin/scan-deposits', {});
        const summaryText = this.formatTronDepositScanSummary(data);
        const isError = data.success === false;
        this.setTronDepositScanStatus(summaryText, { error: isError });
        this.showAdminToast(summaryText, isError ? 'error' : 'ok');
        return data;
      } catch (err) {
        const msg = err.message || 'Deposit scan failed';
        this.setTronDepositScanStatus(msg, { error: true });
        this.showAdminToast(msg, 'error');
        throw err;
      } finally {
        this._tronDepositScanInFlight = false;
        buttons.forEach((b, i) => {
          b.disabled = false;
          b.textContent = prevLabels[i] || 'Trigger Deposit Credit Scan';
        });
      }
    },

    renderTronAutoSweepReadiness(data) {
      const el = $('masterWalletAutoSweepReadiness');
      if (!el || !data) return;
      const netts = data.netts || data.preflight?.netts || {};
      const paused = Boolean(data.transfers_paused);
      const ready = Boolean(data.ready);
      const parts = [
        'Netts: ' + (netts.configured ? 'configured' : 'missing API URL/key'),
        netts.real_ip_valid || netts.real_ip_set ? 'whitelist IP set' : 'TRON_NETTS_REAL_IP missing',
        paused ? 'transfers PAUSED' : 'transfers allowed',
        ready ? 'ready to sweep' : 'not ready — fix blockers in preflight',
      ];
      el.textContent = parts.join(' · ');
      el.classList.toggle('text-danger', !ready);
    },

    getTronAutoSweepLimit() {
      const inputs = document.querySelectorAll('.js-tron-auto-sweep-limit');
      for (const el of inputs) {
        const n = Number(el.value);
        if (Number.isFinite(n) && n >= 1) {
          return Math.min(2000, Math.floor(n));
        }
      }
      return 500;
    },

    syncTronAutoSweepLimitInputs(source) {
      const limit = this.getTronAutoSweepLimit();
      document.querySelectorAll('.js-tron-auto-sweep-limit').forEach((el) => {
        if (el === source) return;
        el.value = String(limit);
      });
    },

    async loadTronAutoSweepStatus() {
      if (!this.hasPermission('master_wallet')) return null;
      try {
        const limit = this.getTronAutoSweepLimit();
        const data = await this.api('GET', '/api/admin/tron/auto-sweep?verify=1&limit=' + encodeURIComponent(limit));
        const minUsdt = Number(data.min_usdt);
        if (Number.isFinite(minUsdt)) {
          this._tronSweepMinUsdt = minUsdt;
          const label = $('masterWalletSweepMinLabel');
          if (label) label.textContent = String(minUsdt);
        }
        this.renderTronAutoSweepReadiness(data);
        return data;
      } catch (err) {
        console.warn('[admin] auto-sweep status', err.message);
        return null;
      }
    },

    /** @deprecated use loadTronAutoSweepStatus */
    async loadTronSweepConfig() {
      return this.loadTronAutoSweepStatus();
    },

    formatTronSweepSummary(data) {
      const sweep = data.sweep || data.summary || data;
      const minUsdt = Number(data.min_usdt ?? sweep.minUsdt ?? this._tronSweepMinUsdt ?? 25);
      const checked = Number(sweep.checked || 0);
      const swept = Number(sweep.swept || 0);
      const skipped = Number(sweep.skipped || 0);
      const failed = Number(sweep.failed || 0);
      const dryRun = Boolean(data.dry_run ?? sweep.dryRun);
      const totalUsdt = Number(data.total_usdt ?? 0);
      const transferCount = Number(data.transfer_count ?? 0);
      const prefix = dryRun ? 'Dry-run' : 'Auto-sweep';
      let line = (
        prefix + ' finished — checked ' + checked
        + ', swept ' + swept
        + ', skipped ' + skipped
        + ', failed ' + failed
        + ' (min ' + minUsdt + ' USDT)'
      );
      if (totalUsdt > 0) {
        line += dryRun
          ? (' — would move ~' + totalUsdt.toFixed(2) + ' USDT')
          : (' — ' + totalUsdt.toFixed(2) + ' USDT to master (' + transferCount + ' tx)');
      }
      return line;
    },

    formatTronSweepDetailLog(data) {
      const transfers = Array.isArray(data?.transfers) ? data.transfers : [];
      if (!transfers.length) return '';
      const lines = transfers.slice(0, 8).map((t) => {
        const amt = Number(t.amount_usdt || 0).toFixed(2);
        const uid = t.user_id != null ? ('user #' + t.user_id) : 'address';
        const tail = t.tx_id ? (' tx ' + String(t.tx_id).slice(0, 12) + '…') : (t.dry_run ? ' (dry-run)' : '');
        return '• ' + uid + ': $' + amt + ' USDT' + tail;
      });
      if (transfers.length > 8) lines.push('• … +' + (transfers.length - 8) + ' more');
      return lines.join('\n');
    },

    tronAutoSweepIsDryRunButton(btn) {
      return Boolean(btn?.matches?.('[data-tron-auto-sweep-dry-run]'));
    },

    tronAutoSweepDefaultLabel(btn) {
      const fromAttr = btn?.getAttribute?.('data-default-label');
      if (fromAttr) return fromAttr.trim();
      return this.tronAutoSweepIsDryRunButton(btn) ? 'Dry-run sweep' : 'Auto-sweep (Netts)';
    },

    tronAutoSweepBusyLabel(btn) {
      return this.tronAutoSweepIsDryRunButton(btn) ? 'Dry-run…' : 'Sweeping…';
    },

    async runTronAutoSweep(opts = {}) {
      const dryRun = Boolean(opts.dryRun);
      if (!this.hasPermission('master_wallet')) {
        this.showAdminToast('Master wallet permission required', 'error');
        return;
      }
      if (this._tronSweepInFlight) {
        this.showAdminToast('A deposit sweep is already running', 'error');
        return;
      }

      let config = null;
      try {
        config = await this.loadTronAutoSweepStatus();
      } catch (_) {
        config = null;
      }
      const minUsdt = Number(
        config?.min_usdt ?? this._tronSweepMinUsdt ?? 25
      );
      const addressCount = Number(config?.address_count ?? config?.count ?? 0);
      const inFlight = Boolean(config?.in_flight);
      const preflight = config?.preflight || null;
      const preflightBlockers = Array.isArray(preflight?.blockers) ? preflight.blockers : [];
      const transfersPaused = Boolean(config?.transfers_paused);

      if (!dryRun && transfersPaused) {
        this.showAdminToast(
          'Master wallet transfers are paused — use Dry-run sweep or clear WITHDRAWALS_PAUSED / MASTER_WALLET_TRANSFERS_PAUSED.',
          'error'
        );
        return;
      }

      if (preflightBlockers.length && !dryRun) {
        this.showAdminToast(
          'Sweep preflight failed: ' + preflightBlockers.join(', '),
          'error'
        );
        return;
      }

      if (inFlight) {
        this.showAdminToast('A deposit sweep is already in progress on the server', 'error');
        return;
      }

      const sweepLimit = this.getTronAutoSweepLimit();
      const confirmMsg = [
        dryRun ? 'Run dry-run auto-sweep?' : 'Run auto-sweep to master (Netts energy)?',
        '',
        'Scans custodial HD deposit addresses and moves USDT to the master wallet.',
        'Up to ' + sweepLimit + ' custodial address(es) per run.',
        'Only balances at or above ' + minUsdt + ' USDT are swept.',
        addressCount ? ('Registered custodial addresses: ' + addressCount) : '',
        preflight?.netts?.configured === false
          ? 'Warning: TRON_ENERGY_API_URL / TRON_ENERGY_API_KEY not fully configured.'
          : '',
        preflight?.address_alignment?.mismatch_count > 0
          ? ('Warning: ' + preflight.address_alignment.mismatch_count + ' deposit address(es) do not match HD seed — run HD resync before sweep.')
          : '',
        '',
        dryRun
          ? 'No Netts orders or USDT transfers will be broadcast.'
          : 'Each qualifying address: Netts /order1h energy rental, then USDT TRC-20 transfer to master.',
      ].filter(Boolean).join('\n');

      if (!window.confirm(confirmMsg)) return;

      const buttonSelectors = '[data-tron-auto-sweep], [data-tron-auto-sweep-dry-run]';
      const buttons = Array.from(document.querySelectorAll(buttonSelectors));
      buttons.forEach((b) => {
        b.disabled = true;
        b.textContent = this.tronAutoSweepBusyLabel(b);
      });
      this.setTronSweepStatus(
        (dryRun ? 'Dry-run auto-sweep' : 'Auto-sweep (Netts)') + ' in progress (min ' + minUsdt + ' USDT)…'
      );
      this._tronSweepInFlight = true;

      try {
        const data = await this.api('POST', '/api/admin/tron/auto-sweep', {
          dry_run: dryRun,
          limit: sweepLimit,
        });
        const summaryText = this.formatTronSweepSummary(data);
        const detailLog = this.formatTronSweepDetailLog(data);
        const statusBlock = detailLog ? (summaryText + '\n' + detailLog) : summaryText;
        const hasFailures = Number(data.sweep?.failed || 0) > 0;
        this.setTronSweepStatus(statusBlock, { error: !data.success && hasFailures });
        this.showAdminToast(summaryText, data.success === false || hasFailures ? 'error' : 'ok');
        if (detailLog) console.info('[admin/auto-sweep]\n' + detailLog);
        await this.loadTronAutoSweepStatus();
        await this.checkMasterWalletBalance({ force: true });
        return data;
      } catch (err) {
        const msg = err.message || 'Auto-sweep failed';
        this.setTronSweepStatus(msg, { error: true });
        this.showAdminToast(msg, 'error');
        throw err;
      } finally {
        this._tronSweepInFlight = false;
        buttons.forEach((b) => {
          b.disabled = false;
          b.textContent = this.tronAutoSweepDefaultLabel(b);
        });
      }
    },

    /** @deprecated use runTronAutoSweep */
    async runTronDepositSweep(opts = {}) {
      return this.runTronAutoSweep({ ...opts, dryRun: false });
    },


    async loadUsdtWithdrawals() {
      const table = $('usdtWithdrawalsTable');
      if (!table) return;
      const filter = ($('usdtWithdrawalFilter') && $('usdtWithdrawalFilter').value) || 'all';
      try {
        const qs = filter === 'all' ? '?status=all' : ('?status=' + encodeURIComponent(filter));
        const data = await this.api('GET', '/api/admin/withdrawals/usdt' + qs);
        const rows = (Array.isArray(data.withdrawals) ? data.withdrawals : [])
          .filter((w) => w.payout_method !== 'bank' && String(w.payout_method || '').toLowerCase() !== 'mmk');
        if (!rows.length) {
          table.innerHTML = '<p class="hint">No TRC20 USDT withdrawals found.</p>';
          return;
        }
        table.innerHTML =
          '<table class="data-table"><thead><tr>' +
            '<th>ID</th><th>User</th><th>Ref</th><th>Network</th><th>Destination</th>' +
            '<th>USDT</th><th>Fee</th><th>Net</th><th>Status</th><th>Actions</th>' +
          '</tr></thead><tbody>' +
          rows.map((w) => {
            const status = String(w.status || '').toLowerCase();
            const actionable = status === 'pending' || status === 'processing';
            const network = w.network || 'TRC20';
            const dest = this.esc((w.wallet_address || ''));
            return '<tr>' +
              '<td>' + w.id + '</td>' +
              '<td>' + this.userIdentityHtml(w) + '</td>' +
              '<td>' + this.esc(w.ref_code || '') + '</td>' +
              '<td>' + this.esc(network) + '</td>' +
              '<td style="max-width:220px;word-break:break-all">' + dest + '</td>' +
              '<td>$' + Number(w.amount_usdt || 0).toFixed(2) + '</td>' +
              '<td>$' + Number(w.fee_usdt || 0).toFixed(2) + '</td>' +
              '<td>$' + Number(w.net_usdt || 0).toFixed(2) + '</td>' +
              '<td>' + this.financeStatusBadge(w.status) + '</td>' +
              '<td class="actions-cell">' +
                (actionable
                  ? '<button type="button" class="btn btn-sm btn-approve" data-action="complete-usdt-wd" data-id="' + w.id + '"' +
                    ' data-method="crypto"' +
                    ' data-usdt="' + Number(w.net_usdt || 0).toFixed(2) + '"' +
                    '>Complete</button>' +
                    '<button type="button" class="btn btn-sm btn-reject" data-action="reject-usdt-wd" data-id="' + w.id + '">Reject</button>'
                  : '') +
              '</td></tr>';
          }).join('') +
          '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">Failed to load USDT withdrawals: ' + this.esc(err.message) + '</p>';
      }
    },

    async loadMmkWithdrawals() {
      const table = $('mmkWithdrawalsTable');
      if (!table) return;
      const filter = ($('mmkWithdrawalFilter') && $('mmkWithdrawalFilter').value) || 'open';
      try {
        const qs = filter === 'all' ? '?status=all' : ('?status=' + encodeURIComponent(filter));
        const data = await this.api('GET', '/api/admin/withdrawals/mmk' + qs);
        const rows = Array.isArray(data.withdrawals) ? data.withdrawals : [];

        // Summary always uses open queue counts when possible
        let summaryRows = rows;
        if (filter !== 'open') {
          try {
            const openData = await this.api('GET', '/api/admin/withdrawals/mmk?status=open');
            summaryRows = Array.isArray(openData.withdrawals) ? openData.withdrawals : [];
          } catch (_) {
            summaryRows = rows.filter((w) => ['pending', 'processing'].includes(String(w.status || '').toLowerCase()));
          }
        }
        const pendingCount = summaryRows.filter((w) => String(w.status || '').toLowerCase() === 'pending').length;
        const processingCount = summaryRows.filter((w) => String(w.status || '').toLowerCase() === 'processing').length;
        const openNet = summaryRows.reduce((sum, w) => sum + (Number(w.net_mmk) || 0), 0);
        if ($('mmkWdPendingCount')) $('mmkWdPendingCount').textContent = String(pendingCount);
        if ($('mmkWdProcessingCount')) $('mmkWdProcessingCount').textContent = String(processingCount);
        if ($('mmkWdOpenNet')) $('mmkWdOpenNet').textContent = Math.round(openNet).toLocaleString() + ' MMK';
        if ($('mmkWdShowingCount')) $('mmkWdShowingCount').textContent = String(rows.length);

        if (!rows.length) {
          table.innerHTML = '<p class="hint">No MMK bank withdrawals for this filter.</p>';
          return;
        }

        table.innerHTML =
          '<table class="data-table"><thead><tr>' +
            '<th>Requested</th><th>User</th><th>Ref</th><th>Source</th><th>Bank payout details</th>' +
            '<th>Amount</th><th>Fee</th><th>Net to send</th><th>Status</th><th>Actions</th>' +
          '</tr></thead><tbody>' +
          rows.map((w) => {
            const status = String(w.status || '').toLowerCase();
            const pending = status === 'pending' || status === 'processing';
            const source = String(w.source || 'mmk_wallet');
            const isUsdtBank = source === 'usdt_bank';
            const proofUrl = w.proof_url || w.proof_path || '';
            const proofBtn = proofUrl
              ? ('<button type="button" class="btn btn-sm btn-secondary proof-thumb-btn" data-src="'
                + this.esc(proofUrl) + '" data-caption="' + this.esc(w.ref_code || 'MMK payout proof')
                + '" data-type="' + (String(w.proof_mime_type || '').includes('pdf') ? 'pdf' : 'image')
                + '">View proof</button>')
              : '';
            const userBlock =
              '<div class="mmk-wd-user-cell">' +
                '<strong>' + this.esc(w.user_name || '—') + '</strong><br>' +
                '<small>#' + w.user_id +
                  (w.user_email ? ' · ' + this.esc(w.user_email) : '') +
                  (w.user_phone ? ' · ' + this.esc(w.user_phone) : '') +
                '</small>' +
                (w.user_balance_mmk != null
                  ? '<br><small>Wallet: ' + Math.round(Number(w.user_balance_mmk) || 0).toLocaleString() + ' MMK</small>'
                  : '') +
              '</div>';
            const bankBlock =
              '<div class="mmk-wd-bank-cell">' +
                '<span class="bank-line"><strong>' + this.esc(w.bank_name || '—') + '</strong></span>' +
                '<span class="bank-line">' + this.esc(w.account_name || '—') + '</span>' +
                '<span class="bank-line"><code>' + this.esc(w.account_number || '—') + '</code></span>' +
                (w.admin_note ? '<span class="bank-line"><small>Note: ' + this.esc(w.admin_note) + '</small></span>' : '') +
              '</div>';
            const sourceLabel = isUsdtBank
              ? ('USDT→MMK'
                + (w.amount_usdt != null
                  ? '<br><small>$' + Number(w.amount_usdt).toFixed(2)
                    + (w.exchange_rate ? (' @ ' + Number(w.exchange_rate).toLocaleString()) : '')
                    + '</small>'
                  : ''))
              : 'MMK wallet';
            const amountCell = isUsdtBank
              ? (Math.round(Number(w.amount_mmk || 0)).toLocaleString()
                + '<br><small>$' + Number(w.amount_usdt || 0).toFixed(2) + ' USDT</small>')
              : Math.round(Number(w.amount_mmk || 0)).toLocaleString();
            const feeCell = isUsdtBank
              ? ('$' + Number(w.fee_usdt || 0).toFixed(2))
              : Math.round(Number(w.fee_mmk || 0)).toLocaleString();
            const actions = pending
              ? ('<div class="mmk-wd-actions">' +
                  '<button type="button" class="btn btn-sm btn-approve" data-action="complete-mmk-wd" data-id="' + w.id + '"'
                    + ' data-source="' + this.esc(source) + '"'
                    + ' data-queue-key="' + this.esc(w.queue_key || (source + ':' + w.id)) + '"'
                    + (isUsdtBank
                      ? (' data-method="bank" data-mmk="' + Math.round(Number(w.amount_mmk || 0)) + '"'
                        + ' data-rate="' + Number(w.exchange_rate || 0) + '"'
                        + ' data-usdt="' + Number(w.net_usdt || 0).toFixed(2) + '"')
                      : '')
                    + '>Approve &amp; payout</button>' +
                  '<button type="button" class="btn btn-sm btn-reject" data-action="reject-mmk-wd" data-id="' + w.id + '"'
                    + ' data-source="' + this.esc(source) + '"'
                    + ' data-queue-key="' + this.esc(w.queue_key || (source + ':' + w.id)) + '">Reject</button>' +
                '</div>')
              : (proofBtn || '<span class="hint">—</span>');

            return '<tr>' +
              '<td><small>' + this.esc(w.created_at || '—') + '</small></td>' +
              '<td>' + userBlock + '</td>' +
              '<td><code>' + this.esc(w.ref_code || '') + '</code></td>' +
              '<td>' + sourceLabel + '</td>' +
              '<td>' + bankBlock + '</td>' +
              '<td>' + amountCell + '</td>' +
              '<td>' + feeCell + '</td>' +
              '<td><strong>' + Math.round(Number(w.net_mmk || 0)).toLocaleString() + '</strong></td>' +
              '<td>' + this.financeStatusBadge(w.status) + '</td>' +
              '<td class="actions-cell">' + actions + '</td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">Failed to load MMK withdrawals: ' + this.esc(err.message) + '</p>';
      }
    },

    async reviewUsdtWithdrawal(id, action, options) {
      options = options || {};
      const wdId = id != null ? String(id) : '';
      if (!wdId) return;

      const btn = options.triggerBtn || null;
      const isBank = btn && btn.getAttribute('data-method') === 'bank';
      const mmkAmount = btn ? Number(btn.getAttribute('data-mmk') || 0) : 0;
      const rate = btn ? Number(btn.getAttribute('data-rate') || 0) : 0;
      const netUsdt = btn ? btn.getAttribute('data-usdt') : '';

      if (action === 'complete' && isBank) {
        const defaultNote = mmkAmount > 0
          ? ('MMK sent via bank/KPay/WavePay — ' + mmkAmount.toLocaleString() + ' MMK @ ' + rate.toLocaleString())
          : 'Bank transfer completed';
        const meta = 'Confirm MMK payout'
          + (mmkAmount > 0 ? (' of ' + mmkAmount.toLocaleString() + ' MMK') : '')
          + (rate > 0 ? (' (rate 1 USDT = ' + rate.toLocaleString() + ' MMK)') : '')
          + (netUsdt ? (' from $' + netUsdt + ' USDT net') : '')
          + '.';
        this._wdProofTriggerBtn = btn;
        this.openWithdrawalProofModal({
          kind: 'usdt',
          id: wdId,
          source: (btn && btn.getAttribute('data-source')) || 'usdt_bank',
          queueKey: (btn && btn.getAttribute('data-queue-key')) || ('usdt_bank:' + wdId),
          meta,
          defaultNote,
        });
        return;
      }

      let note = action === 'reject' ? 'Rejected by admin' : 'Completed by admin';
      let txHash = '';
      try {
        if (action === 'complete') {
          const defaultNote = 'Completed';
          const promptMsg = 'Admin note / TX hash (optional):';
          const entered = window.prompt(promptMsg, defaultNote);
          if (entered === null) return;
          note = String(entered).trim() || defaultNote;
          if (/^(0x)?[a-fA-F0-9]{16,}$/.test(note) || /^[A-Za-z0-9]{20,}$/.test(note)) {
            txHash = note;
          }
        } else {
          const entered = window.prompt('Rejection reason (optional):', 'Rejected by admin');
          if (entered === null) return;
          note = String(entered).trim() || 'Rejected by admin';
        }
      } catch (_) {}

      const prevLabel = btn ? btn.textContent : '';
      if (btn) {
        btn.disabled = true;
        btn.textContent = action === 'complete' ? 'Completing…' : 'Rejecting…';
      }

      try {
        const path = '/api/admin/withdrawals/usdt/' + encodeURIComponent(wdId) + '/' + (action === 'complete' ? 'complete' : 'reject');
        const body = { admin_note: note };
        if (txHash) body.tx_hash = txHash;
        const data = await this.api('POST', path, body);
        alert(data.message || 'USDT withdrawal updated');
        await Promise.all([
          this.loadUsdtWithdrawals(),
          this.loadUsers(),
          this.loadTransactions(),
        ]);
      } catch (err) {
        alert(err.message || 'Failed to update USDT withdrawal');
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevLabel || (action === 'complete' ? 'Complete' : 'Reject');
        }
      }
    },

    async reviewMmkWithdrawal(id, action, options) {
      options = options || {};
      const wdId = id != null ? String(id) : '';
      if (!wdId) return;

      const btn = options.triggerBtn || null;
      const source = (btn && btn.getAttribute('data-source')) || 'mmk_wallet';
      const queueKey = (btn && btn.getAttribute('data-queue-key')) || (source + ':' + wdId);

      if (action === 'complete') {
        this._wdProofTriggerBtn = btn;
        this.openWithdrawalProofModal({
          kind: source === 'usdt_bank' ? 'usdt' : 'mmk',
          id: wdId,
          source,
          queueKey,
          meta: (source === 'usdt_bank' ? 'USDT→MMK bank payout' : 'MMK withdrawal')
            + ' #' + wdId + ' — attach the bank transfer slip to save on the transaction and email the user.',
          defaultNote: 'Bank transfer completed',
        });
        return;
      }

      let note = 'Rejected by admin';
      try {
        const entered = window.prompt('Rejection reason (optional):', note);
        if (entered === null) return;
        note = String(entered).trim() || note;
      } catch (_) {}

      const prevLabel = btn ? btn.textContent : '';
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Rejecting…';
      }

      try {
        // Unified reject endpoint — source/queue_key select the correct table.
        const path = '/api/admin/withdrawals/mmk/' + encodeURIComponent(wdId) + '/reject';
        const data = await this.api('POST', path, {
          admin_note: note,
          source,
          queue_key: queueKey,
        });
        alert(data.message || 'MMK withdrawal updated');
        await Promise.all([
          this.loadMmkWithdrawals(),
          this.loadUsdtWithdrawals(),
          this.loadUsers(),
          this.loadTransactions(),
        ]);
      } catch (err) {
        alert(err.message || 'Failed to update MMK withdrawal');
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevLabel || 'Reject';
        }
      }
    },

    renderPurposeBadge(d) {
      const purpose = d.purpose || 'topup';
      if (purpose === 'usdt_topup' && (d.is_p2p || d.deposit_channel === 'p2p' || d.metadata?.deposit_channel === 'p2p')) {
        return '<span class="deposit-purpose-badge usdt">P2P USDT</span>';
      }
      if (purpose === 'card_issuance') {
        return '<span class="deposit-purpose-badge">New Card</span>';
      }
      if (purpose === 'card_reload') {
        return '<span class="deposit-purpose-badge reload">Card Reload</span>';
      }
      if (purpose === 'usdt_topup') {
        return '<span class="deposit-purpose-badge usdt">USDT Top-Up</span>';
      }
      return '<span class="deposit-purpose-badge wallet">MMK Top-up</span>';
    },

    async loadSettings() {
      try {
        const data = await this.api('GET', '/api/admin/settings');
        const p = data.pricing || {};
        if ($('settingCardFee')) $('settingCardFee').value = p.card_issuance_fee_usd ?? 5;
        if ($('settingFundingFeePercent')) {
          $('settingFundingFeePercent').value = p.card_funding_fee_percent ?? 0;
        }
        if ($('settingMinDeposit')) $('settingMinDeposit').value = p.minimum_initial_deposit_usd ?? 10;
        if ($('settingCardReloadFixed')) {
          $('settingCardReloadFixed').value = p.card_reload_fee_usd ?? 3.5;
        }
        if ($('settingReloadFeePercent')) {
          $('settingReloadFeePercent').value = p.card_reload_fee_percent ?? 0;
        }
        if ($('settingCardReloadMinFee')) {
          $('settingCardReloadMinFee').value = p.card_reload_fee_minimum_usd ?? 0;
        }
        if ($('settingMinUsdtDeposit')) $('settingMinUsdtDeposit').value = p.minimum_usdt_deposit ?? data.settings?.minimum_usdt_deposit ?? 5;
        if ($('settingMinUsdtReload')) $('settingMinUsdtReload').value = p.minimum_usdt_reload ?? data.settings?.minimum_usdt_reload ?? 5;
        if ($('settingDepositFeeFixed')) {
          $('settingDepositFeeFixed').value = p.deposit_service_fee_fixed_usdt ?? 0;
        }
        if ($('settingDepositFeePercent')) {
          $('settingDepositFeePercent').value = p.deposit_service_fee_percent ?? p.payment_service_fee_percent ?? 2;
        }
        if ($('settingWithdrawFeeFixed')) {
          $('settingWithdrawFeeFixed').value = p.withdrawal_service_fee_fixed_usdt ?? 0;
        }
        if ($('settingWithdrawFeePercent')) {
          $('settingWithdrawFeePercent').value = p.withdrawal_service_fee_percent ?? p.payment_service_fee_percent ?? 4;
        }
        if ($('settingWithdrawFeeMinUsdt')) {
          $('settingWithdrawFeeMinUsdt').value = p.withdrawal_service_fee_minimum_usdt ?? 0;
        }
        if ($('settingMinUsdtWithdrawal')) {
          $('settingMinUsdtWithdrawal').value = p.minimum_usdt_withdrawal ?? 10;
        }
        if ($('settingMinMmkWithdrawal')) {
          $('settingMinMmkWithdrawal').value = p.minimum_mmk_withdrawal ?? 10000;
        }
        if ($('settingExchangeRate')) $('settingExchangeRate').value = p.mmk_to_usd_rate ?? 4500;
        if ($('settingEffectiveDate')) {
          $('settingEffectiveDate').value = p.rate_effective_date || this.todayDateInputValue();
        }
        this.updateRateBadge(data.current_rate);
        this.pricingSettings = p;
        this.renderLedgerSummary(data.ledger_summary);
      } catch (err) {
        const out = $('adminSettingsOut');
        if (out) out.textContent = err.message;
      }
    },

    renderLedgerSummary(summary) {
      if (!summary) return;
      const fmtUsdt = (n) => '$' + Number(n || 0).toFixed(2) + ' USDT';
      const fmtMmk = (n) => 'Ks ' + Math.round(Number(n || 0)).toLocaleString() + ' MMK';

      if ($('ledgerTotalUsdt')) $('ledgerTotalUsdt').textContent = fmtUsdt(summary.total_usdt_ledger);
      if ($('ledgerUsdtBreakdown')) {
        const esc = summary.escrow_breakdown || {};
        const legacyP2p = Number(esc.p2p_ads || 0) + Number(esc.p2p_sell_orders || 0);
        const otherEscrow = Math.max(0, Number(summary.escrow_usdt || 0) - legacyP2p);
        const escrowParts = [`Escrow ${fmtUsdt(summary.escrow_usdt)}`];
        if (otherEscrow > 0.0001) escrowParts.push(`holds ${fmtUsdt(otherEscrow)}`);
        if (legacyP2p > 0.0001) escrowParts.push(`legacy ${fmtUsdt(legacyP2p)}`);
        $('ledgerUsdtBreakdown').textContent =
          `Available ${fmtUsdt(summary.available_usdt)} · ${escrowParts.join(' · ')}`;
      }
      if ($('ledgerTotalMmk')) $('ledgerTotalMmk').textContent = fmtMmk(summary.total_mmk);
      if ($('ledgerPlatformRevenue')) $('ledgerPlatformRevenue').textContent = fmtUsdt(summary.platform_revenue_usdt);
      if ($('ledgerPendingWithdrawals')) {
        const pending = summary.pending_withdrawals || {};
        $('ledgerPendingWithdrawals').textContent =
          `Pending withdrawals: ${fmtUsdt(pending.net_usdt)} net (${pending.count || 0} request${pending.count === 1 ? '' : 's'})`;
      }
    },

    async loadExchangeRateHistory() {
      const table = $('exchangeRateHistoryTable');
      if (!table) return;

      try {
        const data = await this.api('GET', '/api/admin/exchange-rate-history');
        const history = Array.isArray(data.history) ? data.history : [];

        if (data.current_rate) this.updateRateBadge(data.current_rate);

        if (!history.length) {
          table.innerHTML = '<p class="hint">No exchange rate history yet.</p>';
          return;
        }

        table.innerHTML =
          '<table class="data-table">' +
            '<thead><tr>' +
              '<th>Effective Date &amp; Time</th><th>USD/MMK Rate</th>' +
              '<th>Card Fee (USD)</th><th>Min Deposit</th><th>Updated By</th><th>Notes</th>' +
            '</tr></thead>' +
            '<tbody>' +
            history.map((row) =>
              '<tr>' +
                '<td><small>' + this.esc(row.effective_at || row.created_at) + '</small></td>' +
                '<td><strong>' + Number(row.mmk_to_usd_rate).toLocaleString() + '</strong></td>' +
                '<td>$' + Number(row.card_issuance_fee_usd).toFixed(2) + '</td>' +
                '<td>$' + Number(row.minimum_initial_deposit_usd || 0).toFixed(2) + '</td>' +
                '<td>' + this.esc(row.updated_by || 'admin') + '</td>' +
                '<td><small>' + this.esc(row.notes || '—') + '</small></td>' +
              '</tr>'
            ).join('') +
            '</tbody>' +
          '</table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async loadDeposits(options) {
      options = options || {};
      const table = $('depositsTable');
      if (!table) return;

      const hasExistingRows = Boolean(table.querySelector('table.data-table'));
      if (!hasExistingRows) {
        table.innerHTML = '<p class="hint">Loading deposits…</p>';
      } else {
        table.classList.add('is-refreshing');
      }

      try {
        const filterEl = $('depositFilter');
        const filter = (filterEl && filterEl.value) || 'all';
        let deposits = null;

        // After approve/reject, force the API so we don't show a stale Supabase row
        if (!options.forceApi && window.SupabaseBridge?.isReady()) {
          deposits = await window.SupabaseBridge.fetchAdminDeposits({ status: filter });
        }
        if (!deposits) {
          const qs = filter === 'pending' ? '' : '?status=' + encodeURIComponent(filter);
          const data = await this.api('GET', '/api/admin/deposits' + qs);
          deposits = Array.isArray(data.deposits) ? data.deposits : [];
        }

        this.depositsById = {};
        deposits.forEach((d) => {
          this.depositsById[d.id] = d;
          this.depositsById[String(d.id)] = d;
        });

        if (!deposits.length) {
          table.innerHTML = '<p class="hint">No deposit requests found.</p>';
          return;
        }

        table.innerHTML =
          '<table class="data-table">' +
            '<thead><tr>' +
              '<th>ID</th><th>User</th><th>Purpose</th><th>Pricing Breakdown</th><th>Deposit Ref</th>' +
              '<th>MMK</th><th>USD</th><th>Method</th><th>Status</th><th>Actions</th>' +
            '</tr></thead>' +
            '<tbody>' +
            deposits.map((d) => {
              const pending = ['SUBMITTED', 'UNDER_REVIEW', 'PENDING'].indexOf(String(d.status || '').toUpperCase()) !== -1;
              return '<tr>' +
                '<td>' + d.id + '</td>' +
                '<td>' + this.userIdentityHtml(d) + '</td>' +
                '<td>' + this.renderPurposeBadge(d) + '</td>' +
                '<td>' + this.renderPricingBreakdown(d) + '</td>' +
                '<td>' + this.renderDepositRefCell(d) + '</td>' +
                '<td>' + Number(d.amount_mmk || 0).toLocaleString() + '</td>' +
                '<td>$' + Number(d.amount_usd || 0).toFixed(2) + '</td>' +
                '<td>' + this.esc(d.payment_method || 'KBZPay') + '</td>' +
                '<td>' + this.financeStatusBadge(d.status) + '</td>' +
                '<td class="actions-cell">' +
                  '<button type="button" class="btn btn-sm btn-secondary" data-action="view-deposit-receipt" data-id="' + d.id + '">View Receipt</button>' +
                  (pending
                    ? '<button type="button" class="btn btn-sm btn-approve" data-action="approve-deposit" data-id="' + d.id + '">Approve</button>' +
                      '<button type="button" class="btn btn-sm btn-reject" data-action="reject-deposit" data-id="' + d.id + '">Reject</button>'
                    : '') +
                '</td>' +
              '</tr>';
            }).join('') +
            '</tbody>' +
          '</table>';
      } catch (err) {
        console.error('[Admin] loadDeposits:', err);
        table.innerHTML = '<p class="hint" style="color:#ef4444">Failed to load deposits: ' + this.esc(err.message) + '</p>';
      } finally {
        table.classList.remove('is-refreshing');
      }
    },

    openProofLightbox(src, caption, type) {
      const img = $('adminProofLightboxImg');
      const video = $('adminProofLightboxVideo');
      if (!img || !video || !src) return;
      const safeSrc = this.preferHttpsMediaUrl(src);

      if (type === 'video') {
        img.classList.add('hidden');
        img.removeAttribute('src');
        video.src = safeSrc;
        video.classList.remove('hidden');
        video.controls = true;
        video.play().catch(function () {});
      } else {
        video.pause();
        video.classList.add('hidden');
        video.removeAttribute('src');
        video.load();
        img.src = safeSrc;
        img.classList.remove('hidden');
      }

      const captionEl = $('adminProofLightboxCaption');
      if (captionEl) captionEl.textContent = caption || '';
      const lightbox = $('adminProofLightbox');
      if (lightbox) lightbox.classList.remove('hidden');
    },

    closeProofLightbox() {
      const video = $('adminProofLightboxVideo');
      if (video) {
        video.pause();
        video.classList.add('hidden');
        video.removeAttribute('src');
        video.load();
      }
      const img = $('adminProofLightboxImg');
      if (img) {
        img.classList.add('hidden');
        img.src = '';
      }
      const lightbox = $('adminProofLightbox');
      if (lightbox) lightbox.classList.add('hidden');
    },

    async reviewDeposit(id, action, options) {
      options = options || {};
      const depositId = id != null ? String(id) : '';
      if (!depositId) {
        alert('Missing deposit id');
        return;
      }

      const deposit = this.depositsById[depositId]
        || this.depositsById[parseInt(depositId, 10)]
        || null;

      let note = action === 'reject' ? 'Rejected by admin' : 'Approved';
      try {
        const promptMsg = action === 'reject'
          ? 'Rejection reason (optional):'
          : 'Admin note (optional):';
        const promptDefault = action === 'reject' ? 'Rejected by admin' : 'Approved';
        const entered = window.prompt(promptMsg, promptDefault);
        if (entered === null) return; // user cancelled
        note = String(entered).trim() || promptDefault;
      } catch (promptErr) {
        // Some WebViews block window.prompt — continue with default note
        console.warn('[Admin] prompt unavailable, using default note:', promptErr.message);
      }

      const btn = options.triggerBtn || null;
      const prevLabel = btn ? btn.textContent : '';
      if (btn) {
        btn.disabled = true;
        btn.textContent = action === 'approve' ? 'Approving…' : 'Rejecting…';
      }

      try {
        console.log('[Admin] reviewDeposit', action, 'id=', depositId, deposit?.purpose);

        const data = await this.api('POST', '/api/admin/deposits/' + encodeURIComponent(depositId) + '/review', {
          action: action,
          admin_note: note,
          rejection_reason: action === 'reject' ? note : undefined,
        });

        console.log('[Admin] reviewDeposit result:', data.message, data.card ? 'card=' + data.card.id : '');

        // Prefer API source of truth after mutation (avoids stale Supabase race)
        await Promise.all([
          this.loadDeposits({ forceApi: true }),
          this.loadTransactions(),
          this.loadUsers(),
          this.loadPendingCards(),
          this.loadPendingReloads(),
        ]);

        if (options.closeReceiptModal) {
          this.closeDepositReceiptModal();
        }

        if (action === 'approve') {
          if (data.card) {
            alert(data.message || 'Deposit approved and card activated automatically.');
          } else if (deposit && deposit.purpose === 'card_issuance' && !options.skipIssueForm) {
            alert(data.message || 'Deposit verified. Activate the pending card to complete issuance.');
            this.fillIssueCardFormFromDeposit(deposit);
            this.switchTab('cards');
          } else {
            alert(data.message || 'Deposit approved and wallet credited.');
          }
        } else {
          alert(data.message || 'Deposit rejected.');
        }
      } catch (err) {
        console.error('[Admin] reviewDeposit failed:', err);
        alert(err.message || 'Failed to update deposit');
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevLabel || (action === 'approve' ? 'Approve' : 'Reject');
        }
      }
    },

    formatAdminPagoMoney(value, currency = 'USD') {
      const n = Number(value);
      if (!Number.isFinite(n)) return '—';
      const cur = String(currency || 'USD').toUpperCase();
      return cur === 'USD' ? `$${n.toFixed(2)}` : `${n.toFixed(2)} ${cur}`;
    },

    readAdminPagoWalletSlice(balance, keys) {
      if (!balance || typeof balance !== 'object') return null;
      for (const key of keys) {
        const raw = balance[key];
        if (raw == null) continue;
        if (typeof raw === 'number') return raw;
        if (typeof raw === 'object') {
          if (raw.display_amount != null) return Number(raw.display_amount);
          if (raw.amount != null) return Number(raw.amount);
          if (raw.balance != null) return Number(raw.balance);
        }
      }
      return null;
    },

    renderAdminPagoBalanceTiles(balance) {
      const tiles = [
        {
          label: 'Funding wallet',
          value: this.readAdminPagoWalletSlice(balance, ['master_wallet_balance', 'funding', 'funding_wallet', 'funding_balance', 'wallet_funding']),
        },
        {
          label: 'Visa wallet',
          value: this.readAdminPagoWalletSlice(balance, ['visa_wallet_balance', 'visa', 'visa_wallet', 'visa_balance', 'wallet_visa']),
        },
        {
          label: 'Gift card wallet',
          value: this.readAdminPagoWalletSlice(balance, ['giftcard_wallet_balance', 'giftcard', 'gift_card', 'giftcard_wallet', 'gift_card_wallet', 'giftcard_balance']),
        },
      ];
      return tiles.map((tile) =>
        '<div class="sa-balance">' +
          '<span class="sa-balance-label">' + this.esc(tile.label) + '</span>' +
          '<span class="sa-balance-value">' + this.esc(this.formatAdminPagoMoney(tile.value)) + '</span>' +
        '</div>'
      ).join('');
    },

    renderAdminPagoLogTable(rows, columns) {
      const list = Array.isArray(rows) ? rows : [];
      if (!list.length) return '<p class="hint" style="margin:0">No rows returned.</p>';
      const head = columns.map((col) => '<th>' + this.esc(col.label) + '</th>').join('');
      const body = list.slice(0, 40).map((row) => {
        const cells = columns.map((col) => {
          let val = typeof col.pick === 'function' ? col.pick(row) : row[col.key];
          if (val == null || val === '') val = '—';
          return '<td>' + this.esc(String(val)) + '</td>';
        }).join('');
        return '<tr>' + cells + '</tr>';
      }).join('');
      return (
        '<table class="data-table">' +
          '<thead><tr>' + head + '</tr></thead>' +
          '<tbody>' + body + '</tbody>' +
        '</table>'
      );
    },

    async loadPagoAdminBalance() {
      const row = $('adminPagoBalanceRow');
      if (!row) return;
      try {
        const data = await this.api('GET', '/api/admin/pagocards/balance');
        const balance = data.balance || data;
        row.innerHTML = this.renderAdminPagoBalanceTiles(balance);
      } catch (err) {
        row.innerHTML = '<p class="hint" style="margin:0;color:#f87171;grid-column:1/-1">' + this.esc(err.message || 'Balance unavailable') + '</p>';
      }
    },

    async loadPagoAdminAllCards() {
      const table = $('adminPagoCardsTable');
      const metaEl = $('adminPagoCardsMeta');
      if (!table) return;
      table.innerHTML = '<p class="hint">Loading Pagocards inventory…</p>';
      if (metaEl) metaEl.textContent = '';
      const brand = $('adminPagoBrandFilter')?.value || 'visa';
      const email = $('adminPagoEmailFilter')?.value?.trim() || '';
      const perPage = parseInt($('adminPagoPerPage')?.value, 10) || 20;
      try {
        const data = await this.api('POST', '/api/admin/pagocards/allcards', {
          brand,
          per_page: perPage,
          page: 1,
          email,
        });
        const cards = Array.isArray(data.cards) ? data.cards : [];
        if (!cards.length) {
          table.innerHTML = '<p class="hint">No Pagocards matched this filter.</p>';
        } else {
          table.innerHTML =
            '<table class="data-table">' +
              '<thead><tr>' +
                '<th>User</th><th>Brand</th><th>Pago card ID</th><th>Status</th><th>Balance</th><th>Local ID</th>' +
              '</tr></thead>' +
              '<tbody>' +
              cards.map((c) =>
                '<tr>' +
                  '<td>' + this.userIdentityHtml({
                    id: c.local_user_id,
                    email: c.user_email || c.email,
                    name: c.user_name,
                  }) + '</td>' +
                  '<td>' + this.esc(c.brand || c.product_code || '—') + '</td>' +
                  '<td><code>' + this.esc(c.pago_card_id || '—') + '</code></td>' +
                  '<td>' + this.cardStatusBadge(c.status || c.pago_status) + '</td>' +
                  '<td>' + this.esc(this.formatAdminPagoMoney(c.balance_usd)) + '</td>' +
                  '<td>' + this.esc(c.local_card_id != null ? String(c.local_card_id) : '—') + '</td>' +
                '</tr>'
              ).join('') +
              '</tbody>' +
            '</table>';
        }
        if (metaEl && data.meta) {
          const bits = [];
          if (data.meta.total != null) bits.push('Total: ' + data.meta.total);
          if (data.meta.page != null) bits.push('Page: ' + data.meta.page);
          if (data.meta.per_page != null) bits.push('Per page: ' + data.meta.per_page);
          metaEl.textContent = bits.join(' · ');
        }
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async loadPagoAdminDeposits() {
      const table = $('adminPagoDepositsTable');
      if (!table) return;
      try {
        const data = await this.api('GET', '/api/admin/pagocards/deposits');
        const rows = Array.isArray(data.deposits) ? data.deposits : [];
        table.innerHTML = this.renderAdminPagoLogTable(rows, [
          { label: 'When', pick: (r) => r.created_at || r.date || r.timestamp },
          { label: 'Amount', pick: (r) => this.formatAdminPagoMoney(r.amount ?? r.display_amount ?? r.usd, r.currency) },
          { label: 'Type', pick: (r) => r.type || r.kind || r.status },
          { label: 'Ref', pick: (r) => r.reference || r.transaction_id || r.id },
        ]);
      } catch (err) {
        table.innerHTML = '<p class="hint" style="margin:0;color:#f87171">' + this.esc(err.message) + '</p>';
      }
    },

    async loadPagoAdminTransactions() {
      const table = $('adminPagoTransactionsTable');
      if (!table) return;
      try {
        const data = await this.api('GET', '/api/admin/pagocards/transactions');
        const rows = Array.isArray(data.transactions) ? data.transactions : [];
        table.innerHTML = this.renderAdminPagoLogTable(rows, [
          { label: 'When', pick: (r) => r.created_at || r.date || r.timestamp },
          { label: 'Amount', pick: (r) => this.formatAdminPagoMoney(r.amount ?? r.display_amount, r.currency) },
          { label: 'Card', pick: (r) => r.card_id || r.pago_card_id || r.last_four },
          { label: 'Detail', pick: (r) => r.description || r.type || r.status },
        ]);
      } catch (err) {
        table.innerHTML = '<p class="hint" style="margin:0;color:#f87171">' + this.esc(err.message) + '</p>';
      }
    },

    loadPagoAdminDashboard() {
      if (!this.hasPermission('cards')) return;
      this.loadPagoAdminBalance();
      this.loadPagoAdminAllCards();
      this.loadPagoAdminDeposits();
      this.loadPagoAdminTransactions();
    },

    async loadPendingCards() {
      const table = $('pendingCardsTable');
      if (!table) return;

      try {
        let cards = null;
        if (window.SupabaseBridge?.isReady()) {
          cards = await window.SupabaseBridge.fetchAdminPendingCards();
        }
        if (!cards) {
          const data = await this.api('GET', '/api/admin/cards/pending');
          cards = Array.isArray(data.cards) ? data.cards : [];
        }
        this.pendingCardsById = {};
        cards.forEach((c) => { this.pendingCardsById[c.id] = c; });

        if (!cards.length) {
          table.innerHTML = '<p class="hint">' + this.esc(typeof t === 'function' ? t('no_pending_card_requests') : 'No pending card requests.') + '</p>';
          return;
        }

        const th = (key, fallback) => (typeof t === 'function' ? t(key) : fallback);

        table.innerHTML =
          '<table class="data-table">' +
            '<thead><tr>' +
              '<th>' + th('th_id', 'ID') + '</th><th>' + th('th_user', 'User') + '</th><th>' + th('th_status', 'Status') + '</th><th>' + th('th_holder', 'Holder') + '</th><th>' + th('th_pricing', 'Pricing') + '</th><th>' + th('th_deposit_ref', 'Deposit Ref') + '</th><th>' + th('th_requested', 'Requested') + '</th><th>' + th('th_actions', 'Actions') + '</th>' +
            '</tr></thead>' +
            '<tbody>' +
            cards.map((c) => {
              const depositPending = c.deposit_status
                && ['SUBMITTED', 'UNDER_REVIEW', 'PENDING'].indexOf(c.deposit_status) !== -1;
              const depositVerified = c.deposit_status === 'VERIFIED';
              const awaitingPayment = c.deposit_id && !depositPending && !depositVerified;
              const statusLabel = c.display_status || c.issuance_status || (typeof t === 'function' ? t('pending_issuance') : 'PENDING_ISSUANCE');
              const issueLabel = typeof t === 'function' ? t('btn_issue_card') : 'Issue Card';
              const rejectLabel = typeof t === 'function' ? t('btn_reject') : 'Reject';

              return '<tr>' +
                '<td>' + c.id + '</td>' +
                '<td>' + this.userIdentityHtml(c) + '</td>' +
                '<td><span class="badge">' + this.esc(statusLabel) + '</span></td>' +
                '<td>' + this.esc(c.card_holder_name || c.name || '—') + '</td>' +
                '<td>' + this.renderPricingBreakdown({ purpose: 'card_issuance', pricing: c.pricing, pricing_breakdown: c.pricing, amount_usd: c.pricing?.total_usd_required, amount_mmk: c.pricing?.total_mmk, metadata: { card_request_id: c.id } }) + '</td>' +
                '<td>' + this.renderDepositRefCell(c) + '</td>' +
                '<td>' + this.esc(c.created_at || '—') + '</td>' +
                '<td class="actions-cell">' +
                  (awaitingPayment
                    ? '<span class="hint">' + this.esc(c.deposit_status || 'Awaiting payment') + '</span>'
                    : '<button type="button" class="btn btn-sm btn-approve" data-action="issue-card" data-id="' + c.id + '">' + issueLabel + '</button>' +
                      '<button type="button" class="btn btn-sm btn-reject" data-action="reject-card" data-id="' + c.id + '">' + rejectLabel + '</button>') +
                '</td>' +
              '</tr>';
            }).join('') +
            '</tbody>' +
          '</table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    cardStatusSelectOptions(currentStatus) {
      const current = String(currentStatus || 'active').toLowerCase();
      const options = [
        { value: 'active', label: 'ACTIVE' },
        { value: 'suspended', label: 'SUSPENDED' },
        { value: 'frozen', label: 'FROZEN' },
        { value: 'terminated', label: 'TERMINATED' },
      ];
      return options.map((o) =>
        '<option value="' + o.value + '"' + (current === o.value ? ' selected' : '') + '>' + o.label + '</option>'
      ).join('');
    },

    async loadIssuedCards() {
      const table = $('issuedCardsTable');
      if (!table) return;

      try {
        const data = await this.api('GET', '/api/admin/cards/issued');
        const cards = Array.isArray(data.cards) ? data.cards : [];
        this.issuedCardsById = {};
        cards.forEach((c) => { this.issuedCardsById[c.id] = c; });

        if (!cards.length) {
          table.innerHTML = '<p class="hint">No issued virtual cards yet.</p>';
          return;
        }

        table.innerHTML =
          '<table class="data-table">' +
            '<thead><tr>' +
              '<th>ID</th><th>User</th><th>Card</th><th>Current Status</th><th>New Status</th><th>Reason (optional)</th><th>Updated</th><th>Actions</th>' +
            '</tr></thead>' +
            '<tbody>' +
            cards.map((c) =>
              '<tr>' +
                '<td>' + c.id + '</td>' +
                '<td>' + this.userIdentityHtml(c) + '</td>' +
                '<td><code>' + this.esc(c.label) + '</code><br><small>' + this.esc(c.card_holder_name || '—') + '</small></td>' +
                '<td>' + this.cardStatusBadge(c.display_status || c.status) +
                  (c.status_reason ? '<br><small class="hint">' + this.esc(c.status_reason) + '</small>' : '') +
                '</td>' +
                '<td><select class="admin-card-status-select" data-card-status-select aria-label="New status for card ' + c.id + '">' +
                  this.cardStatusSelectOptions(c.status) +
                '</select></td>' +
                '<td><input type="text" class="admin-card-status-reason" data-card-status-reason placeholder="Reason shown to user" value="' + this.esc(c.status_reason || '') + '" /></td>' +
                '<td><small>' + this.esc(c.created_at || '—') + '</small></td>' +
                '<td class="actions-cell">' +
                  '<button type="button" class="btn btn-sm btn-secondary" data-action="edit-card" data-id="' + c.id + '">Edit</button> ' +
                  '<button type="button" class="btn btn-sm btn-primary" data-action="update-card-status" data-id="' + c.id + '">Update Status</button>' +
                '</td>' +
              '</tr>'
            ).join('') +
            '</tbody>' +
          '</table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async updateIssuedCardStatus(cardId, status, statusReason) {
      if (!cardId || !status) return;
      try {
        const data = await this.api('POST', '/api/admin/cards/' + cardId + '/status', {
          status,
          status_reason: statusReason || undefined,
        });
        await this.loadIssuedCards();
        alert(data.message || 'Card status updated');
      } catch (err) {
        alert(err.message || 'Failed to update card status');
      }
    },


    formatUserAuthStatus(status) {
      const s = String(status || 'active').toLowerCase();
      if (s === 'blocked' || s === 'suspended') return 'blocked';
      return s || 'active';
    },

    renderUserBlockButton(user) {
      const blocked = this.formatUserAuthStatus(user.auth_status) === 'blocked';
      if (blocked) {
        return '<button type="button" class="btn btn-sm btn-secondary unblock-user-btn" data-uid="' + user.id + '" data-email="' + this.esc(user.email || '') + '">Unblock User</button>';
      }
      return '<button type="button" class="btn btn-sm btn-secondary block-user-btn" data-uid="' + user.id + '" data-email="' + this.esc(user.email || '') + '">Block User</button>';
    },

    _deleteUserTarget: null,

    openDeleteUserModal(target) {
      const id = target && target.id;
      if (!id) return;
      this._deleteUserTarget = {
        id: String(id),
        email: target.email || '',
        name: target.name || '',
      };
      const meta = $('deleteUserMeta');
      if (meta) {
        const bits = ['#' + this._deleteUserTarget.id];
        if (this._deleteUserTarget.name) bits.push(this._deleteUserTarget.name);
        if (this._deleteUserTarget.email) bits.push(this._deleteUserTarget.email);
        meta.textContent = bits.join(' · ');
      }
      const errEl = $('deleteUserError');
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
      const btn = $('deleteUserConfirmBtn');
      if (btn) btn.disabled = false;
      const modal = $('deleteUserModal');
      if (modal) {
        modal.classList.remove('hidden');
        modal.setAttribute('aria-hidden', 'false');
      }
      if (btn) btn.focus();
    },

    closeDeleteUserModal() {
      const modal = $('deleteUserModal');
      if (modal) {
        modal.classList.add('hidden');
        modal.setAttribute('aria-hidden', 'true');
      }
      this._deleteUserTarget = null;
      const btn = $('deleteUserConfirmBtn');
      if (btn) btn.disabled = false;
    },

    async submitDeleteUser() {
      const target = this._deleteUserTarget;
      const errEl = $('deleteUserError');
      const btn = $('deleteUserConfirmBtn');
      if (!target || !target.id) return;
      if (btn) btn.disabled = true;
      try {
        await this.api('POST', '/api/admin/users/' + encodeURIComponent(target.id) + '/delete', {
          confirm: 'DELETE',
        });
        this.closeDeleteUserModal();
        await this.loadUsers();
      } catch (err) {
        if (errEl) {
          errEl.textContent = (err && err.message) || 'Failed to delete user';
          errEl.classList.remove('hidden');
        }
        if (btn) btn.disabled = false;
      }
    },

    async setUserBlocked(userId, status) {
      const label = status === 'blocked' ? 'block' : 'unblock';
      const reason = window.prompt(
        status === 'blocked'
          ? 'Optional reason for blocking this user (shown in audit log):'
          : 'Optional note for unblocking this user:',
        ''
      );
      if (reason === null) return;
      if (!window.confirm('Are you sure you want to ' + label + ' user #' + userId + '?')) return;
      try {
        const data = await this.api('POST', '/api/admin/users/' + userId + '/status', {
          status: status,
          reason: reason || undefined,
        });
        await this.loadUsers();
        alert((data && data.message) || ('User ' + label + 'ed'));
      } catch (err) {
        alert((err && err.message) || ('Failed to ' + label + ' user'));
      }
    },

    usersListState: {
      limit: 50,
      offset: 0,
      total: 0,
      has_more: false,
      q: '',
      status: '',
      sort: 'created_at_desc',
      loading: false,
    },

    getUsersListFiltersFromDom() {
      const qEl = $('usersSearchInput');
      const statusEl = $('usersStatusFilter');
      const sortEl = $('usersSort');
      const sizeEl = $('usersPageSize');
      const size = sizeEl ? parseInt(sizeEl.value, 10) : 50;
      return {
        q: qEl ? String(qEl.value || '').trim() : (this.usersListState.q || ''),
        status: statusEl ? String(statusEl.value || '').trim() : (this.usersListState.status || ''),
        sort: sortEl ? String(sortEl.value || 'created_at_desc') : (this.usersListState.sort || 'created_at_desc'),
        limit: Number.isFinite(size) && size > 0 ? size : 50,
      };
    },

    updateUsersPagerUi() {
      const pager = $('usersPager');
      const prevBtn = $('usersPrevBtn');
      const nextBtn = $('usersNextBtn');
      const moreBtn = $('usersLoadMoreBtn');
      const label = $('usersPageLabel');
      const st = this.usersListState || {};
      const total = Number(st.total || 0);
      const limit = Number(st.limit || 50);
      const offset = Number(st.offset || 0);
      const shownFrom = total === 0 ? 0 : offset + 1;
      const shownTo = Math.min(offset + limit, total);
      const page = limit > 0 ? Math.floor(offset / limit) + 1 : 1;
      const pages = limit > 0 ? Math.max(1, Math.ceil(total / limit)) : 1;

      if (pager) pager.style.display = '';
      if (label) {
        label.textContent = total
          ? ('Page ' + page + ' / ' + pages + ' · ' + shownFrom + '–' + shownTo + ' of ' + total)
          : '';
      }
      if (prevBtn) prevBtn.disabled = offset <= 0 || st.loading;
      if (nextBtn) nextBtn.disabled = !st.has_more || st.loading;
      if (moreBtn) {
        moreBtn.disabled = !st.has_more || st.loading;
        moreBtn.style.display = st.has_more ? '' : 'none';
      }
    },

    renderUsersMirrorStatus(mirror) {
      const mirrorEl = $('usersMirrorStatus');
      if (!mirrorEl) return;
      const m = mirror;
      if (m && m.enabled && m.turso_total != null && m.supabase_total != null) {
        const missing = typeof m.missing_count === 'number'
          ? m.missing_count
          : (Array.isArray(m.missing_user_ids) ? m.missing_user_ids.length : 0);
        mirrorEl.textContent = m.in_sync
          ? ('Supabase mirror in sync (' + m.supabase_total + ' wallet' + (m.supabase_total === 1 ? '' : 's') + ')')
          : ('Supabase mirror: ' + m.supabase_total + ' / ' + m.turso_total
            + ' wallets' + (missing ? (' — missing ' + missing) : ''));
      } else if (m && m.reason) {
        mirrorEl.textContent = 'Supabase mirror unavailable: ' + m.reason;
      } else {
        mirrorEl.textContent = '';
      }
    },

    async loadUsersMirrorStatus() {
      try {
        const data = await this.api('GET', '/api/admin/users/mirror-status');
        this.renderUsersMirrorStatus(data && data.mirror);
      } catch (err) {
        const mirrorEl = $('usersMirrorStatus');
        if (mirrorEl) mirrorEl.textContent = 'Supabase mirror status failed: ' + (err.message || 'error');
      }
    },

    bindUsersTableRowActions(table) {
      if (!table) return;
      table.querySelectorAll('.adj-usdt-wallet').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.openBalanceAdjustModal({
            userId: btn.dataset.uid,
            balanceUsdt: btn.dataset.usdt,
          });
        });
      });
      table.querySelectorAll('.block-user-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.setUserBlocked(btn.dataset.uid, 'blocked'));
      });
      table.querySelectorAll('.unblock-user-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.setUserBlocked(btn.dataset.uid, 'active'));
      });
      table.querySelectorAll('.delete-user-btn').forEach((btn) => {
        btn.addEventListener('click', () => this.openDeleteUserModal({
          id: btn.dataset.uid,
          email: btn.dataset.email || '',
          name: btn.dataset.name || '',
        }));
      });
    },

    formatUserCreated(value) {
      if (!value) return '—';
      const raw = String(value).trim();
      const parsed = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
      if (Number.isNaN(parsed.getTime())) return this.esc(raw);
      return parsed.toLocaleString();
    },

    renderUsersRowsHtml(users) {
      return users.map((u) =>
        '<tr class="user-directory-row" data-user-id="' + this.esc(u.id) + '" data-user-email="' + this.esc(u.email || '') + '" data-user-name="' + this.esc(u.name || '') + '" title="Open user details">' +
          '<td class="user-id-cell">' + this.esc(u.id) +
            (u.auth_user_id ? '<span class="user-auth-id">' + this.esc(u.auth_user_id) + '</span>' : '') +
          '</td>' +
          '<td class="user-name-cell">' + this.esc(u.name || '—') +
            (u.source === 'supabase' ? ' <span class="hint">Supabase</span>' : '') +
          '</td>' +
          '<td class="user-email-cell">' + this.esc(u.email || '—') + '</td>' +
          '<td><strong>$' + Number(u.balance_usdt || 0).toFixed(2) + ' USDT</strong></td>' +
          '<td>' + this.esc(this.formatUserAuthStatus(u.auth_status)) + '</td>' +
          '<td>' + this.formatUserCreated(u.created_at) + '</td>' +
          '<td class="actions-cell">' +
            '<button type="button" class="btn btn-sm btn-secondary view-card-requests">Card Requests</button>' +
            '<button type="button" class="btn btn-sm btn-secondary adj-usdt-wallet" data-uid="' + u.id + '" data-usdt="' + Number(u.balance_usdt || 0) + '">Adjust USDT</button> ' +
            this.renderUserBlockButton(u) +
            '<button type="button" class="btn btn-sm delete-user-btn" data-uid="' + this.esc(u.id) + '" data-email="' + this.esc(u.email || '') + '" data-name="' + this.esc(u.name || '') + '">Delete User</button>' +
          '</td>' +
        '</tr>'
      ).join('');
    },

    async loadUsers(opts = {}) {
      const table = $('usersTable');
      if (!table) return;
      const countEl = $('usersTableCount');
      const append = Boolean(opts.append);
      const reset = opts.reset !== false && !append;

      if (!this.usersListState) {
        this.usersListState = { limit: 50, offset: 0, total: 0, has_more: false, q: '', status: '', sort: 'created_at_desc', loading: false };
      }

      if (reset) {
        const filters = this.getUsersListFiltersFromDom();
        this.usersListState.q = filters.q;
        this.usersListState.status = filters.status;
        this.usersListState.sort = filters.sort;
        this.usersListState.limit = Math.min(Math.max(filters.limit || 50, 1), 10000);
        this.usersListState.offset = 0;
      } else if (typeof opts.offset === 'number') {
        this.usersListState.offset = Math.max(0, opts.offset);
      }

      if (opts.q != null) this.usersListState.q = String(opts.q || '').trim();
      if (opts.status != null) this.usersListState.status = String(opts.status || '').trim();
      if (opts.sort != null) this.usersListState.sort = String(opts.sort || 'created_at_desc');
      if (opts.limit != null) this.usersListState.limit = Math.min(Math.max(parseInt(opts.limit, 10) || 50, 1), 10000);

      const st = this.usersListState;
      if (st.loading) return;
      st.loading = true;
      this.updateUsersPagerUi();

      try {
        const params = new URLSearchParams();
        params.set('limit', String(st.limit));
        params.set('offset', String(st.offset));
        params.set('sort', st.sort || 'created_at_desc');
        if (st.q) params.set('q', st.q);
        if (st.status) params.set('status', st.status);
        // Keep list lean — mirror is loaded separately.
        const data = await this.api('GET', '/api/admin/users?' + params.toString());
        const users = Array.isArray(data.users) ? data.users : [];
        const total = Number(data.total != null ? data.total : users.length);
        const limit = Number(data.limit != null ? data.limit : st.limit);
        const offset = Number(data.offset != null ? data.offset : st.offset);
        const hasMore = Boolean(data.has_more);

        st.total = total;
        st.limit = limit;
        st.offset = offset;
        st.has_more = hasMore;

        if (countEl) {
          const shown = append
            ? Math.min(offset + users.length, total)
            : Math.min(offset + users.length, total);
          countEl.textContent = total
            ? ('Showing ' + (append ? shown : (users.length ? (offset + 1) + '–' + (offset + users.length) : '0'))
              + ' of ' + total + ' user' + (total === 1 ? '' : 's'))
            : 'No users found';
        }

        if (data.mirror) this.renderUsersMirrorStatus(data.mirror);

        if (!users.length && !append) {
          table.innerHTML = '<p class="hint">No users found.</p>';
          this.updateUsersPagerUi();
          return;
        }

        const rowsHtml = this.renderUsersRowsHtml(users);
        if (append) {
          let tbody = table.querySelector('tbody');
          if (!tbody) {
            table.innerHTML =
              '<table class="data-table">' +
                '<thead><tr><th>ID</th><th>Name</th><th>Email</th><th>USDT Wallet</th><th>Status</th><th>Joined</th><th>Actions</th></tr></thead>' +
                '<tbody></tbody></table>';
            tbody = table.querySelector('tbody');
          }
          tbody.insertAdjacentHTML('beforeend', rowsHtml);
          this.bindUsersTableRowActions(tbody);
        } else {
          table.innerHTML =
            '<table class="data-table">' +
              '<thead><tr><th>ID</th><th>Name</th><th>Email</th><th>USDT Wallet</th><th>Status</th><th>Joined</th><th>Actions</th></tr></thead>' +
              '<tbody>' + rowsHtml + '</tbody></table>';
          this.bindUsersTableRowActions(table);
        }

        this.updateUsersPagerUi();
        if (!opts.skipMirror) this.loadUsersMirrorStatus();
      } catch (err) {
        if (countEl) countEl.textContent = '';
        if (!append) {
          table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
        }
        this.updateUsersPagerUi();
      } finally {
        this.usersListState.loading = false;
        this.updateUsersPagerUi();
      }
    },

    async usersGoPrevPage() {
      const st = this.usersListState || { limit: 50, offset: 0 };
      const nextOffset = Math.max(0, Number(st.offset || 0) - Number(st.limit || 50));
      await this.loadUsers({ reset: false, append: false, offset: nextOffset, skipMirror: true });
    },

    async usersGoNextPage() {
      const st = this.usersListState || { limit: 50, offset: 0, has_more: false };
      if (!st.has_more) return;
      const nextOffset = Number(st.offset || 0) + Number(st.limit || 50);
      await this.loadUsers({ reset: false, append: false, offset: nextOffset, skipMirror: true });
    },

    async usersLoadMore() {
      const st = this.usersListState || { limit: 50, offset: 0, has_more: false };
      if (!st.has_more) return;
      const nextOffset = Number(st.offset || 0) + Number(st.limit || 50);
      await this.loadUsers({ reset: false, append: true, offset: nextOffset, skipMirror: true });
    },

    async backfillUserWallets() {
      const btn = $('usersBackfillWalletsBtn');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Starting sync…';
      }
      try {
        // Background chunked sync — do not await the full job (gateway 504).
        const data = await this.api('POST', '/api/admin/users/backfill-wallets', {});
        if (data && data.mirror) this.renderUsersMirrorStatus(data.mirror);

        const deadline = Date.now() + 90000;
        let last = data && data.backfill;
        while (Date.now() < deadline) {
          const status = last && last.status;
          if (status === 'completed' || status === 'failed' || status === 'skipped') break;
          if (btn && last) {
            const synced = last.synced != null ? last.synced : 0;
            const total = last.total != null ? last.total : '?';
            btn.textContent = 'Syncing… ' + synced + '/' + total;
          }
          await new Promise((r) => setTimeout(r, 1200));
          const poll = await this.api('GET', '/api/admin/users/backfill-wallets');
          last = poll && poll.backfill;
          if (poll && poll.mirror) this.renderUsersMirrorStatus(poll.mirror);
        }

        await this.loadUsers({ reset: true, skipMirror: true });
        await this.loadUsersMirrorStatus();

        if (last && last.status === 'completed') {
          alert('Supabase wallet mirror sync finished ('
            + (last.synced || 0) + '/' + (last.total || 0)
            + (last.failed ? (', failed ' + last.failed) : '')
            + ').');
        } else if (last && last.status === 'failed') {
          alert(last.error || 'Supabase wallet mirror sync failed');
        } else if (last && (last.status === 'running' || last.status === 'starting')) {
          alert('Sync is still running in the background. Refresh mirror status in a moment.');
        }
      } catch (err) {
        alert(err.message || 'Backfill failed');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Sync Supabase wallet mirrors';
        }
      }
    },

    async loadTransactions() {
      const table = $('transactionsTable');
      if (!table) return;

      const category = this.txCategory || 'usdt_deposit';
      const categoryLabels = {
        usdt_deposit: 'USDT deposit',
        usdt_withdrawal: 'USDT withdrawal',
        card_issuance: 'card issuance',
        card_reload: 'card reload',
        mmk_withdrawal: 'MMK withdrawal',
      };

      try {
        const userFilter = $('txUserFilter');
        const userId = userFilter && userFilter.value;
        let path = '/api/admin/transactions?category=' + encodeURIComponent(category);
        if (userId) path += '&user_id=' + encodeURIComponent(userId);
        const data = await this.api('GET', path);
        const transactions = Array.isArray(data.transactions) ? data.transactions : [];

        if (!transactions.length) {
          table.innerHTML = '<p class="hint">No ' + (categoryLabels[category] || category) + ' transactions yet.</p>';
          return;
        }

        if (category === 'usdt_deposit') {
          table.innerHTML =
            '<table class="data-table">' +
              '<thead><tr>' +
              '<th>Time</th><th>Reference</th><th>User</th><th>Amount</th>' +
              '<th>Network</th><th>Deposit Address</th><th>Tx Hash</th><th>Status / Notes</th>' +
              '</tr></thead><tbody>' +
              transactions.map((t) => {
                const hash = t.tx_hash || '';
                const hashShort = hash
                  ? ('<code title="' + this.esc(hash) + '">' + this.esc(hash.slice(0, 10) + '…' + hash.slice(-6)) + '</code>')
                  : '—';
                const addr = t.deposit_address || '';
                const addrCell = addr
                  ? ('<code style="word-break:break-all;font-size:0.8em">' + this.esc(addr) + '</code>'
                    + (t.derivation_path ? '<br><small>' + this.esc(t.derivation_path) + '</small>' : ''))
                  : '—';
                const notes = [t.user_note, t.admin_note].filter(Boolean).map((n) => this.esc(n)).join('<br>') || '';
                return '<tr>' +
                  '<td><small>' + this.esc(t.reviewed_at || t.submitted_at || t.created_at || '—') + '</small></td>' +
                  '<td><code>' + this.esc(t.ref_code || ('DEP-' + t.id)) + '</code>' +
                    (t.tron_order_id ? '<br><small>order ' + this.esc(t.tron_order_id) + '</small>' : '') +
                  '</td>' +
                  '<td>' + this.userIdentityHtml(t) + '</td>' +
                  '<td><strong>$' + Number(t.amount_usdt || 0).toFixed(2) + '</strong></td>' +
                  '<td>' + this.esc(t.network || 'TRC20') + '</td>' +
                  '<td style="max-width:220px">' + addrCell + '</td>' +
                  '<td style="max-width:180px;word-break:break-all">' + hashShort + '</td>' +
                  '<td><span class="badge">' + this.esc(t.status) + '</span>' +
                    (notes ? '<br><small>' + notes + '</small>' : '') +
                  '</td>' +
                '</tr>';
              }).join('') +
              '</tbody></table>';
          return;
        }

        if (category === 'usdt_withdrawal') {
          table.innerHTML =
            '<table class="data-table">' +
              '<thead><tr>' +
              '<th>Time</th><th>Reference</th><th>User</th><th>Amount / Fee / Net</th>' +
              '<th>Method</th><th>Destination</th><th>Tx Hash</th><th>Status / Logs</th>' +
              '</tr></thead><tbody>' +
              transactions.map((t) => {
                const isBank = String(t.payout_method || '').toLowerCase() === 'bank';
                const method = isBank ? 'Bank (USDT→MMK)' : (t.network || 'Crypto');
                const dest = isBank
                  ? this.esc((t.bank_name || '') + ' · ' + (t.account_name || '') + ' · ' + (t.account_number || ''))
                  : ('<code style="word-break:break-all;font-size:0.8em">' + this.esc(t.wallet_address || '—') + '</code>');
                const hash = t.tx_hash || '';
                const hashShort = hash
                  ? ('<code title="' + this.esc(hash) + '">' + this.esc(hash.slice(0, 10) + '…' + hash.slice(-6)) + '</code>')
                  : '—';
                const amounts = '$' + Number(t.amount_usdt || 0).toFixed(2)
                  + '<br><small>fee $' + Number(t.fee_usdt || 0).toFixed(2)
                  + ' · net <strong>$' + Number(t.net_usdt || 0).toFixed(2) + '</strong></small>';
                const logBits = [];
                if (t.processed_by_name) logBits.push('by ' + this.esc(t.processed_by_name));
                if (t.admin_note) logBits.push(this.esc(t.admin_note));
                return '<tr>' +
                  '<td><small>' + this.esc(t.processed_at || t.created_at || '—') + '</small></td>' +
                  '<td><code>' + this.esc(t.ref_code || ('WD-' + t.id)) + '</code></td>' +
                  '<td>' + this.userIdentityHtml(t) + '</td>' +
                  '<td>' + amounts + '</td>' +
                  '<td>' + this.esc(method) + '</td>' +
                  '<td style="max-width:220px">' + dest + '</td>' +
                  '<td style="max-width:180px;word-break:break-all">' + hashShort + '</td>' +
                  '<td><span class="badge">' + this.esc(t.status) + '</span>' +
                    (logBits.length ? '<br><small>' + logBits.join(' · ') + '</small>' : '') +
                  '</td>' +
                '</tr>';
              }).join('') +
              '</tbody></table>';
          return;
        }

        if (category === 'card_issuance') {
          table.innerHTML =
            '<table class="data-table">' +
              '<thead><tr>' +
              '<th>Time</th><th>Reference</th><th>User</th><th>Card Load</th>' +
              '<th>Platform Fee</th><th>Total Charged</th><th>Wallet</th><th>Status</th>' +
              '</tr></thead><tbody>' +
              transactions.map((t) =>
                '<tr>' +
                  '<td><small>' + this.esc(t.created_at || '—') + '</small></td>' +
                  '<td><code>' + this.esc(t.ref_code) + '</code>' +
                    (t.card_last_four ? '<br><small>•••• ' + this.esc(t.card_last_four) + '</small>' : '') +
                  '</td>' +
                  '<td>' + this.userIdentityHtml(t) + '</td>' +
                  '<td>$' + Number(t.provider_load_usd || 0).toFixed(2) + '</td>' +
                  '<td><strong>$' + Number(t.platform_markup_usd || 0).toFixed(2) + '</strong></td>' +
                  '<td>' + Number(t.total_charge_usdt || 0).toFixed(2) + ' USDT</td>' +
                  '<td>' + this.esc((t.wallet_type || '—').toUpperCase()) + '</td>' +
                  '<td><span class="badge">' + this.esc(t.status) + '</span></td>' +
                '</tr>'
              ).join('') +
              '</tbody></table>';
          return;
        }

        if (category === 'mmk_withdrawal') {
          table.innerHTML =
            '<table class="data-table">' +
              '<thead><tr>' +
              '<th>Time</th><th>Reference</th><th>User</th><th>Amount</th>' +
              '<th>Fee</th><th>Net</th><th>Bank</th><th>Status</th><th>Proof</th>' +
              '</tr></thead><tbody>' +
              transactions.map((t) => {
                const proofUrl = t.proof_url || t.proof_path || '';
                const proofCell = proofUrl
                  ? ('<button type="button" class="btn btn-sm btn-secondary proof-thumb-btn" data-src="'
                    + this.esc(proofUrl) + '" data-caption="' + this.esc(t.ref_code || 'Proof')
                    + '" data-type="' + (String(t.proof_mime_type || '').includes('pdf') ? 'pdf' : 'image')
                    + '">View</button>')
                  : '—';
                return '<tr>' +
                  '<td><small>' + this.esc(t.processed_at || t.created_at || '—') + '</small></td>' +
                  '<td><code>' + this.esc(t.ref_code) + '</code></td>' +
                  '<td>' + this.userIdentityHtml(t) + '</td>' +
                  '<td>' + Math.round(Number(t.amount_mmk || 0)).toLocaleString() + ' MMK</td>' +
                  '<td>' + Math.round(Number(t.fee_mmk || 0)).toLocaleString() + ' MMK</td>' +
                  '<td><strong>' + Math.round(Number(t.net_mmk || 0)).toLocaleString() + ' MMK</strong></td>' +
                  '<td><small>' + this.esc(t.bank_name || '—') + '</small></td>' +
                  '<td><span class="badge">' + this.esc(t.status) + '</span></td>' +
                  '<td>' + proofCell + '</td>' +
                '</tr>';
              }).join('') +
              '</tbody></table>';
          return;
        }

        table.innerHTML =
          '<table class="data-table">' +
            '<thead><tr>' +
            '<th>Time</th><th>Reload ID</th><th>User</th><th>Reload Amount</th>' +
            '<th>Fee / Markup</th><th>Wallet</th><th>Provider Status</th>' +
            '</tr></thead><tbody>' +
            transactions.map((t) =>
              '<tr>' +
                '<td><small>' + this.esc(t.reviewed_at || t.created_at || '—') + '</small></td>' +
                '<td><code>' + this.esc(t.ref_code || ('RELOAD-' + t.id)) + '</code></td>' +
                '<td>' + this.userIdentityHtml(t) + '</td>' +
                '<td>$' + Number(t.reload_amount_usd || 0).toFixed(2) + '</td>' +
                '<td><strong>$' + Number(t.fee_profit_usd || 0).toFixed(2) + '</strong></td>' +
                '<td>' + this.esc((t.wallet_type || '—').toUpperCase()) + '</td>' +
                '<td><span class="badge">' + this.esc(t.provider_status || t.status) + '</span></td>' +
              '</tr>'
            ).join('') +
            '</tbody></table>';
      } catch (err) {
        table.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    yangonDateString(now = new Date()) {
      try {
        return new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Yangon',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(now);
      } catch (_) {
        return now.toISOString().slice(0, 10);
      }
    },

    initTxCsvExportControls() {
      const dateInput = $('txExportDate');
      if (dateInput && !dateInput.value) {
        dateInput.value = this.yangonDateString();
      }
      const btn = $('txExportCsvBtn');
      if (btn) {
        btn.addEventListener('click', () => {
          this.downloadTransactionsCsv().catch((err) => {
            const status = $('txExportStatus');
            if (status) status.textContent = err.message || 'CSV export failed';
          });
        });
      }
    },

    async downloadTransactionsCsv() {
      const status = $('txExportStatus');
      const btn = $('txExportCsvBtn');
      const date = $('txExportDate')?.value || this.yangonDateString();
      const source = $('txExportSource')?.value || 'card_issuance';
      const userId = $('txUserFilter')?.value?.trim();

      let path = '/api/admin/transactions/csv?date=' + encodeURIComponent(date)
        + '&source=' + encodeURIComponent(source);
      if (userId) path += '&user_id=' + encodeURIComponent(userId);

      if (status) status.textContent = 'Preparing CSV…';
      if (btn) btn.disabled = true;

      try {
        const res = await fetch(path, {
          method: 'GET',
          headers: this.headers(),
        });

        if (res.status === 401) {
          this.clearSession();
          this.showLogin();
          throw new Error('Admin session expired — please sign in again');
        }

        if (!res.ok) {
          let message = 'CSV export failed';
          try {
            const data = await res.json();
            message = data.error || message;
          } catch (_) { /* ignore */ }
          throw new Error(message);
        }

        const blob = await res.blob();
        const disposition = res.headers.get('Content-Disposition') || '';
        const match = /filename="([^"]+)"/i.exec(disposition);
        const filename = match?.[1] || ('eisy-transactions-' + date + '.csv');
        const rowCount = res.headers.get('X-Export-Row-Count') || '?';

        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);

        if (status) {
          status.textContent = 'Downloaded ' + filename + ' (' + rowCount + ' rows, Asia/Yangon).';
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async loadSupportThreads() {
      const list = $('supportThreadsList');
      if (!list) return;

      try {
        const q = new URLSearchParams();
        const filters = this.supportFilters || {};
        if (filters.category && filters.category !== 'all') q.set('category', filters.category);
        if (filters.priority && filters.priority !== 'all') q.set('priority', filters.priority);
        if (filters.status && filters.status !== 'all') q.set('status', filters.status);
        const qs = q.toString();
        const data = await this.api('GET', '/api/admin/support/threads' + (qs ? ('?' + qs) : ''));
        const threads = Array.isArray(data.threads) ? data.threads : [];

        if (!threads.length) {
          list.innerHTML = '<p class="hint">No support tasks match these filters.</p>';
          return;
        }

        this._fetchMeta['admin:supportThreads'] = Date.now();

        list.innerHTML = threads.map((t) => {
          const pri = String(t.priority || 'medium').toLowerCase();
          const st = String(t.status || 'pending').toLowerCase();
          return (
            '<div class="thread-item' + (t.id === this.activeThreadId ? ' active' : '') +
            (pri === 'high' ? ' is-urgent' : '') +
            '" data-id="' + t.id + '" role="button" tabindex="0">' +
              '<div class="thread-item-top">' +
                '<strong>' + this.esc(t.subject) + '</strong>' +
                '<span class="support-badge priority-' + this.esc(pri) + '">' + this.esc(this.supportPriorityLabel(pri)) + '</span>' +
              '</div>' +
              '<small>' +
                this.esc(this.userIdentityText(t)) +
                ' · <span class="support-badge category">' + this.esc(this.supportCategoryLabel(t.category)) + '</span>' +
                ' · <span class="support-badge status-' + this.esc(st) + '">' + this.esc(this.supportStatusLabel(st)) + '</span>' +
              '</small>' +
            '</div>'
          );
        }).join('');

        list.querySelectorAll('.thread-item').forEach((el) => {
          const open = () => this.openThread(parseInt(el.dataset.id, 10));
          el.addEventListener('click', open);
          el.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              open();
            }
          });
        });
      } catch (err) {
        list.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }
    },

    async openThread(id) {
      this.activeThreadId = id;
      this._supportLastMessageId = 0;
      this.stopSupportMessagePolling();
      try {
        const data = await this.api('GET', '/api/admin/support/threads/' + id + '/messages');
        const thread = data.thread || {};
        const messages = Array.isArray(data.messages) ? data.messages : [];
        this._supportLastMessageId = messages.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);

        const title = $('supportThreadTitle');
        if (title) title.textContent = thread.subject || 'Task';
        const subtitle = $('supportTicketSubtitle');
        if (subtitle) {
          const who = this.userIdentityText(thread);
          subtitle.textContent = who + ' · ' + this.supportCategoryLabel(thread.category);
        }

        const meta = $('supportTaskMeta');
        const statusValue = thread.status === 'open'
          ? 'pending'
          : (thread.status === 'closed' ? 'completed' : (thread.status || 'pending'));
        if (meta) {
          meta.classList.remove('hidden');
          if ($('supportTaskCategory')) $('supportTaskCategory').value = thread.category || 'general';
          if ($('supportTaskPriority')) $('supportTaskPriority').value = (thread.priority === 'urgent' ? 'high' : thread.priority === 'normal' ? 'medium' : (thread.priority || 'medium'));
          if ($('supportTaskStatus')) $('supportTaskStatus').value = statusValue;
        }
        this.syncSupportStatusButtons(statusValue);

        const replyForm = $('supportReplyForm');
        if (replyForm) replyForm.classList.remove('hidden');

        this.renderSupportMessages(messages);
        this.openSupportTicketModal();
        this.loadSupportThreads();
        this.startSupportMessagePolling(id);
      } catch (err) {
        alert(err.message);
      }
    },

    openSupportTicketModal() {
      const modal = $('supportTicketModal');
      if (!modal) return;
      const wasHidden = modal.classList.contains('hidden');
      modal.classList.remove('hidden');
      modal.setAttribute('aria-hidden', 'false');
      document.body.classList.add('sidebar-scroll-lock');
      if (wasHidden) {
        const resetScroll = () => {
          modal.scrollTop = 0;
          const box = modal.querySelector('.support-ticket-modal');
          if (box) box.scrollTop = 0;
        };
        $('supportReplyText')?.focus({ preventScroll: true });
        resetScroll();
        requestAnimationFrame(resetScroll);
      }
    },

    closeSupportTicketModal() {
      const modal = $('supportTicketModal');
      if (modal) {
        modal.classList.add('hidden');
        modal.setAttribute('aria-hidden', 'true');
      }
      document.body.classList.remove('sidebar-scroll-lock');
      this.stopSupportMessagePolling();
    },

    syncSupportStatusButtons(status) {
      const value = status === 'open' ? 'pending' : (status === 'closed' ? 'completed' : (status || 'pending'));
      document.querySelectorAll('[data-support-status]').forEach((btn) => {
        btn.classList.toggle('is-active', btn.getAttribute('data-support-status') === value);
      });
    },

    renderSupportMessages(messages) {
      const messagesEl = $('supportMessages');
      if (!messagesEl) return;
      messagesEl.innerHTML = (messages || []).map((m) =>
        '<div class="msg msg-' + this.esc(m.sender_type) + '">' +
          '<strong>' + this.esc(m.sender_type) + (m.source === 'telegram' ? ' · telegram' : '') + '</strong>' +
          '<p>' + this.esc(m.message) + '</p>' +
          '<small>' + this.esc(m.created_at) + '</small>' +
        '</div>'
      ).join('');
      messagesEl.scrollTop = messagesEl.scrollHeight;
    },

    startSupportMessagePolling(threadId) {
      this.stopSupportMessagePolling();
      this._supportPollTimer = setInterval(async () => {
        if (this.activeThreadId !== threadId) return;
        if (document.visibilityState !== 'visible') return;
        try {
          const qs = this._supportLastMessageId
            ? ('?after_id=' + encodeURIComponent(this._supportLastMessageId))
            : '';
          const data = await this.api('GET', '/api/admin/support/threads/' + threadId + '/messages' + qs);
          const messages = Array.isArray(data.messages) ? data.messages : [];
          const maxId = messages.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
          if (maxId > (this._supportLastMessageId || 0)) {
            this._supportLastMessageId = maxId;
            this.renderSupportMessages(messages);
            if (!this._isAdminFresh('admin:supportThreads', this.ADMIN_FETCH_TTL_MS.support)) {
              this.loadSupportThreads();
            }
          }
        } catch (_) { /* ignore poll errors */ }
      }, 5000);
    },

    stopSupportMessagePolling() {
      if (this._supportPollTimer) clearInterval(this._supportPollTimer);
      this._supportPollTimer = null;
    },

    async saveSupportTaskMeta() {
      if (!this.activeThreadId) return;
      try {
        await this.api('PATCH', '/api/admin/support/threads/' + this.activeThreadId, {
          category: $('supportTaskCategory')?.value,
          priority: $('supportTaskPriority')?.value,
          status: $('supportTaskStatus')?.value,
        });
        await this.loadSupportThreads();
        await this.openThread(this.activeThreadId);
      } catch (err) {
        alert(err.message);
      }
    },

    moneyUsd(value) {
      return '$' + Number(value || 0).toFixed(2);
    },

    renderNetRevenue(report) {
      const panel = $('netRevenuePanel');
      if (!panel) return;
      this._netRevenue = report;
      const periods = report?.periods || {};
      const periodOrder = [
        ['today', 'Today'],
        ['this_month', 'This Month'],
        ['all_time', 'All Time'],
      ];
      const selected = periodOrder.some(([key]) => key === this._netRevenuePeriod)
        ? this._netRevenuePeriod
        : 'all_time';
      this._netRevenuePeriod = selected;
      const colors = {
        tron_deposit_fees_usd: '#38bdf8',
        withdrawal_fees_usd: '#c4b5fd',
        card_issue_profit_usd: '#4ade80',
        card_topup_markup_usd: '#fbbf24',
      };
      const breakdown = Array.isArray(report?.breakdown) ? report.breakdown : [];
      const selectedPeriod = periods[selected] || {};
      const maxValue = breakdown.reduce((max, row) => Math.max(max, Number(selectedPeriod[row.key] || row[selected] || 0)), 0);
      const total = Number(selectedPeriod.total_net_usd || 0);
      const formula = report?.formula || {};

      const periodCards = periodOrder.map(([key, label]) => {
        const row = periods[key] || {};
        return '<button type="button" class="net-revenue-period' + (key === selected ? ' is-active' : '') + '" data-net-period="' + key + '">' +
          '<span class="net-revenue-kicker">' + label + '</span>' +
          '<strong>' + this.moneyUsd(row.total_net_usd) + '</strong>' +
          '<span class="net-revenue-sub">' + Number(row.transaction_count || 0) + ' revenue records</span>' +
          '</button>';
      }).join('');

      const bars = breakdown.map((row) => {
        const value = Number(selectedPeriod[row.key] || 0);
        const width = maxValue > 0 ? Math.max(2, Math.round((value / maxValue) * 100)) : 0;
        const share = total > 0 ? Math.round((value / total) * 100) : 0;
        return '<div class="net-revenue-bar">' +
          '<div class="net-revenue-bar-meta"><span><i class="net-revenue-swatch" style="background:' + colors[row.key] + '"></i>' + this.esc(row.label) + '</span><strong>' + this.moneyUsd(value) + '</strong></div>' +
          '<div class="net-revenue-track"><span style="width:' + (value > 0 ? width : 0) + '%;background:' + colors[row.key] + '"></span></div>' +
          '<small style="color:#64748b">' + share + '% of this period</small>' +
          '</div>';
      }).join('');

      const stack = total > 0
        ? breakdown.map((row) => {
          const value = Number(selectedPeriod[row.key] || 0);
          const width = (value / total) * 100;
          return width > 0 ? '<span style="width:' + width + '%;background:' + colors[row.key] + '"></span>' : '';
        }).join('')
        : '';

      const sources = breakdown.map((row) => (
        '<div class="net-revenue-source">' +
        '<div><b><i class="net-revenue-swatch" style="background:' + colors[row.key] + '"></i>' + this.esc(row.label) + '</b>' +
        '<small>Today ' + this.moneyUsd(row.today) + ' · Month ' + this.moneyUsd(row.this_month) + '</small></div>' +
        '<div style="text-align:right"><b>' + this.moneyUsd(row.all_time) + '</b><small>All time</small></div>' +
        '</div>'
      )).join('');

      const selectedLabel = (periodOrder.find(([key]) => key === selected) || ['', 'All Time'])[1];
      panel.innerHTML =
        '<div class="net-revenue-periods">' + periodCards + '</div>' +
        '<div class="net-revenue-layout">' +
          '<div class="net-revenue-chart">' +
            '<h3>Breakdown · ' + selectedLabel + '</h3>' +
            '<div class="net-revenue-stack" aria-hidden="true">' + (stack || '<span style="width:100%;background:rgba(148,163,184,0.2)"></span>') + '</div>' +
            (bars || '<p class="hint">No revenue recorded for this period.</p>') +
            '<p class="net-revenue-note">Issuing profit = issuing fee − $' + Number(formula.card_issue_provider_cost_usd ?? 1.5).toFixed(2) +
              ' provider cost. Top-up markup = reload fee − $' + Number(formula.card_reload_provider_cost_usd ?? 1.5).toFixed(2) + ' provider cost.</p>' +
          '</div>' +
          '<div class="net-revenue-sources">' +
            '<h3>All-time sources</h3>' +
            sources +
          '</div>' +
        '</div>';
    },

    async loadRevenueDashboard() {
      const metricsEl = $('revenueMetricsGrid');
      const periodEl = $('revenuePeriodRow');
      const dailyEl = $('revenueDailyTable');
      const auditEl = $('revenueAuditTable');
      const netEl = $('netRevenuePanel');
      if (!metricsEl && !netEl) return;

      if (netEl) netEl.innerHTML = '<p class="hint">Loading total net revenue…</p>';
      if (metricsEl) metricsEl.innerHTML = '<p class="hint">Loading revenue metrics…</p>';
      if (dailyEl) dailyEl.innerHTML = '<p class="hint">Loading…</p>';
      if (auditEl) auditEl.innerHTML = '<p class="hint">Loading…</p>';

      try {
        const report = await this.api('GET', '/api/admin/revenue');
        this.renderNetRevenue(report);
      } catch (err) {
        if (netEl) netEl.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
      }

      try {
        const data = await this.api('GET', '/api/admin/revenue/dashboard');
        const s = data.summary || {};
        const rate = Number(s.mmk_to_usd_rate || 4500);

        metricsEl.innerHTML = `
          <div class="revenue-metric-card highlight">
            <div class="revenue-metric-label">Ledger sample (Today)</div>
            <div class="revenue-metric-value">$${Number(s.today_net_admin_profit_usd || s.today_profit_usd || 0).toFixed(2)}</div>
            <div class="revenue-metric-sub">Card reload + deposit + withdrawal fees (USD equivalent)</div>
          </div>
          <div class="revenue-metric-card">
            <div class="revenue-metric-label">Card Reload Profit</div>
            <div class="revenue-metric-value">$${Number(s.today_card_reload_profit_usd || 0).toFixed(2)}</div>
            <div class="revenue-metric-sub">Today markup/fees · All-time $${Number(s.all_time_card_reload_profit_usd || 0).toFixed(2)}</div>
          </div>
          <div class="revenue-metric-card">
            <div class="revenue-metric-label">Deposit Fees</div>
            <div class="revenue-metric-value">$${Number(s.today_deposit_profit_usd || s.today_deposit_fees_usd || s.today_deposit_profit_usdt || 0).toFixed(2)}</div>
            <div class="revenue-metric-sub">Today deposit markup · All-time $${Number(s.all_time_deposit_profit_usd || s.all_time_deposit_usd || s.all_time_deposit_profit_usdt || 0).toFixed(2)}</div>
          </div>
          <div class="revenue-metric-card">
            <div class="revenue-metric-label">Withdrawal Fees</div>
            <div class="revenue-metric-value">${Number(s.today_withdrawal_profit_usdt || 0).toFixed(2)} USDT</div>
            <div class="revenue-metric-sub">Today · All-time ${Number(s.all_time_withdrawal_profit_usdt || 0).toFixed(2)} USDT · Platform balance ${Number(s.platform_usdt_revenue_balance || 0).toFixed(2)} USDT</div>
          </div>
          <div class="revenue-metric-card">
            <div class="revenue-metric-label">Ledger sample (All time)</div>
            <div class="revenue-metric-value">$${Number(s.all_time_net_admin_profit_usd || s.all_time_profit_usd || 0).toFixed(2)}</div>
            <div class="revenue-metric-sub">${Number(data.counts?.total_fee_events || 0)} fee events recorded</div>
          </div>
        `;

        if (periodEl) {
          const pt = data.period_totals || {};
          periodEl.classList.remove('hidden');
          periodEl.innerHTML = `
            <span class="revenue-period-chip">Today: <strong>$${Number(pt.today || 0).toFixed(2)}</strong></span>
            <span class="revenue-period-chip">Yesterday: <strong>$${Number(pt.yesterday || 0).toFixed(2)}</strong></span>
            <span class="revenue-period-chip">Last 7 Days: <strong>$${Number(pt.last_7_days || 0).toFixed(2)}</strong></span>
            <span class="revenue-period-chip">This Month: <strong>$${Number(pt.this_month || 0).toFixed(2)}</strong></span>
          `;
        }

        const daily = data.daily_breakdown || [];
        if (dailyEl) {
          if (!daily.length) {
            dailyEl.innerHTML = '<p class="hint">No fee collections recorded yet.</p>';
          } else {
            dailyEl.innerHTML =
              '<table class="data-table">' +
              '<thead><tr>' +
              '<th>Date</th><th>Deposit Fees ($)</th><th>Card Reload ($)</th><th>Withdrawal (USDT)</th><th>Card Issue ($)</th><th>Total ($)</th><th>Txns</th>' +
              '</tr></thead><tbody>' +
              daily.map((row) =>
                '<tr>' +
                '<td><strong>' + this.esc(row.label || row.date) + '</strong><br><small>' + this.esc(row.date) + '</small></td>' +
                '<td>$' + Number(row.deposit_fees_usd || row.deposit_fees_usdt || 0).toFixed(2) + '</td>' +
                '<td>$' + Number(row.card_reload_fees_usd || 0).toFixed(2) + '</td>' +
                '<td>' + Number(row.withdrawal_fees_usdt || 0).toFixed(2) + '</td>' +
                '<td>$' + Number(row.card_issue_fees_usd || 0).toFixed(2) + '</td>' +
                '<td><strong>$' + Number(row.total_usd_equivalent || 0).toFixed(2) + '</strong></td>' +
                '<td>' + (row.transaction_count || 0) + '</td>' +
                '</tr>'
              ).join('') +
              '</tbody></table>';
          }
        }

        const audit = data.fee_audit_log || [];
        if (auditEl) {
          if (!audit.length) {
            auditEl.innerHTML = '<p class="hint">No fee audit records yet.</p>';
          } else {
            auditEl.innerHTML =
              '<table class="data-table">' +
              '<thead><tr>' +
              '<th>Date / Time</th><th>Category</th><th>Source</th><th>Order Ref</th><th>Amount</th><th>MMK Equiv.</th><th>Status</th>' +
              '</tr></thead><tbody>' +
              audit.map((row) =>
                '<tr>' +
                '<td>' + this.esc(row.collected_at || '—') + '</td>' +
                '<td><code>' + this.esc(row.fee_type || '—') + '</code></td>' +
                '<td>' + this.esc(row.source) + '</td>' +
                '<td><code>' + this.esc(row.order_ref) + '</code></td>' +
                '<td><strong>' + this.esc(row.amount_display) + '</strong></td>' +
                '<td>' + Math.round(Number(row.amount_mmk || 0)).toLocaleString() + ' MMK</td>' +
                '<td><span class="badge badge-ok">' + this.esc(row.status) + '</span></td>' +
                '</tr>'
              ).join('') +
              '</tbody></table>';
          }
        }
      } catch (err) {
        metricsEl.innerHTML = '<p class="hint" style="color:#ef4444">' + this.esc(err.message) + '</p>';
        if (dailyEl) dailyEl.innerHTML = '';
        if (auditEl) auditEl.innerHTML = '';
        if (periodEl) periodEl.classList.add('hidden');
      }
    },
  };

  function boot() {
    Admin.init();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.Admin = Admin;
})();
