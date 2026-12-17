(() => {
  const menu = document.querySelector('.order-page-menu');
  let countRefreshSequence = 0;
  function badge(path, count, reached, description) {
    const link = menu?.querySelector(`a[href="${path}"]`);
    if (!link || !Number.isSafeInteger(count) || count < 0) return;
    let indicator = link.querySelector('.navigation-count');
    if (!indicator) {
      indicator = document.createElement('span');
      indicator.className = 'navigation-count';
      indicator.setAttribute('aria-hidden', 'true');
      link.append(indicator);
    }
    indicator.textContent = String(count);
    indicator.classList.toggle('limit-reached', reached);
    link.title = description;
    link.setAttribute('aria-label', description);
  }
  async function refreshCounts() {
    const sequence = ++countRefreshSequence;
    const get = async (url) => {
      const response = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) throw new Error('Count unavailable');
      return response.json();
    };
    const [orders, enrollment, catalog] = await Promise.allSettled([
      get('/order/limit'), get('/enroll/limit'), get('/enroll/limit?owner_only=false'),
    ]);
    if (sequence !== countRefreshSequence) return;
    if (orders.status === 'fulfilled') {
      const count = Number(orders.value.total_used ?? orders.value.used);
      badge('/order', count, false, `My instances: ${count}`);
    }
    if (enrollment.status === 'fulfilled') {
      const count = Number(enrollment.value.used);
      badge('/enroll', count, enrollment.value.reached === true, `My images: ${count}${enrollment.value.reached ? ' (limit reached)' : ''}`);
    }
    if (catalog.status === 'fulfilled' && Array.isArray(catalog.value.instances)) {
      const count = catalog.value.instances.length;
      badge('/catalog', count, false, `Catalog: ${count}`);
      const available = catalog.value.instances.filter(item => item.instance && item.image && item.version && item.saashup_enabled !== false && String(item.status || 'ready').toLowerCase() === 'ready');
      if (orders.status === 'fulfilled' && available.length) {
        const checks = await Promise.allSettled(available.map(item => {
          const query = new URLSearchParams({ template: item.instance });
          const profile = item.profile || item.config_profile || catalog.value.profile;
          if (profile) query.set('profile', profile);
          return get(`/order/limit?${query}`);
        }));
        if (sequence !== countRefreshSequence) return;
        const reached = checks.every(check => check.status === 'fulfilled' && check.value.reached === true);
        const used = Number(orders.value.total_used ?? orders.value.used);
        badge('/order', used, reached, `My instances: ${used}${reached ? ' (all available templates have reached their limits)' : ''}`);
      }
    }
  }
  if (menu) {
    refreshCounts();
    window.addEventListener('focus', refreshCounts);
    window.addEventListener('saashup:inventory-changed', refreshCounts);
  }
  const paymentLink = menu?.querySelector('a[href="/payment-methods"]');
  if (paymentLink) {
    fetch('/config', { headers: { Accept: 'application/json' } })
      .then((response) => response.ok ? response.json() : {})
      .then((config) => paymentLink.classList.toggle('hidden', config.payment_available !== true))
      .catch(() => {});
  }

  if (!document.body.classList.contains('payment-page')) return;
  try {
    if (sessionStorage.getItem('saashup_navigation') === 'false') {
      menu?.classList.add('hidden');
      document.querySelector('.top-left-bar .brand-badge')?.classList.add('hidden');
    }
  } catch {}
  fetch('/session/user', { headers: { Accept: 'application/json' } })
    .then((response) => response.ok ? response.json() : null)
    .then((user) => {
      if (!user) return;
      menu?.querySelector('a[href="/enroll"]')?.classList.toggle('hidden', !user.admin && user.public_image === false);
      document.getElementById('adminLink')?.classList.toggle('hidden', !user.admin);
      const name = user.name || user.user || user.email || 'Signed in';
      document.getElementById('authName').textContent = name;
      document.getElementById('authEmail').textContent = user.email && user.email !== name ? user.email : '';
      document.getElementById('authAvatar').textContent = name.trim().charAt(0).toUpperCase() || '?';
      document.getElementById('authUser').classList.remove('hidden');
    })
    .catch(() => {});
  document.getElementById('logoutBtn')?.addEventListener('click', () => {
    localStorage.removeItem('saashup_auth_user');
    window.location.href = `/logout?rd=${encodeURIComponent(window.location.origin + '/')}`;
  });
})();
