(() => {
  const menu = document.querySelector('.order-page-menu');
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
