/* Meridian Market — front-end application */
(function () {
  'use strict';

  var page = document.body.dataset.page || '';
  var currentUser = null;
  var categoriesCache = null;

  /* ---------- helpers ---------- */

  async function api(path, options) {
    var opts = Object.assign({ credentials: 'same-origin', headers: {} }, options || {});
    if (opts.body && typeof opts.body !== 'string') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    var response = await fetch(path, opts);
    var payload;
    try { payload = await response.json(); }
    catch (error) { throw new Error('The server returned an unexpected response.'); }
    if (!response.ok || payload.ok === false) throw new Error(payload.error || ('Request failed (' + response.status + ')'));
    return payload.data;
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function money(value) {
    var number = Number(value || 0);
    return '$' + number.toFixed(2).replace(/\.00$/, '');
  }

  function initials(name) {
    return String(name || '?').trim().split(/\s+/).slice(0, 2).map(function (word) { return word.charAt(0).toUpperCase(); }).join('') || '?';
  }

  function timeAgo(iso) {
    if (!iso) return '';
    var seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (isNaN(seconds)) return '';
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
    if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
    if (seconds < 604800) return Math.floor(seconds / 86400) + 'd ago';
    return new Date(iso).toLocaleDateString();
  }

  function toast(message) {
    var el = document.getElementById('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('is-visible');
    clearTimeout(el._timer);
    el._timer = setTimeout(function () { el.classList.remove('is-visible'); }, 4000);
  }

  var FORMSPREE_ENDPOINT = 'https://formspree.io/f/moedzenw';

  // Fire-and-forget Formspree notification; never blocks the marketplace action.
  function notifyFormspree(fields) {
    var body = new FormData();
    Object.keys(fields || {}).forEach(function (key) {
      if (fields[key] != null) body.append(key, String(fields[key]));
    });
    return fetch(FORMSPREE_ENDPOINT, {
      method: 'POST',
      body: body,
      headers: { 'Accept': 'application/json' }
    }).catch(function () { return null; });
  }

  function statusPill(status) {
    var safe = esc(status || 'active');
    return '<span class="status-pill status-pill--' + safe.replace(/[^a-z_]/g, '') + '">' + safe.replace(/_/g, ' ') + '</span>';
  }

  function requireLogin() {
    if (currentUser) return true;
    toast('Please log in first.');
    var here = location.pathname.split('/').pop() + location.search;
    setTimeout(function () { location.href = 'auth.html?next=' + encodeURIComponent(here); }, 700);
    return false;
  }

  function showModal(title, bodyHtml, confirmLabel, onConfirm) {
    var backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
      '<h2>' + esc(title) + '</h2><div class="modal-body">' + bodyHtml + '</div>' +
      '<div class="modal-actions"><button type="button" class="btn btn--ghost" data-close>Cancel</button>' +
      '<button type="button" class="btn" data-confirm>' + esc(confirmLabel || 'Confirm') + '</button></div></div>';
    document.body.appendChild(backdrop);

    function close() { backdrop.remove(); }
    backdrop.addEventListener('click', function (event) {
      if (event.target === backdrop || event.target.closest('[data-close]')) close();
    });
    backdrop.querySelector('[data-confirm]').addEventListener('click', async function () {
      var button = this;
      button.disabled = true;
      try { await onConfirm(backdrop, close); }
      catch (error) { toast(error.message); }
      finally { button.disabled = false; }
    });
    return close;
  }

  /* ---------- checkout page ---------- */

  var PAY_METHODS = [
    { id: 'card', name: 'Card', note: 'Credit or debit card', icon: '<svg viewBox="0 0 24 24" fill="none"><rect x="2" y="5" width="20" height="14" rx="3" stroke="currentColor" stroke-width="1.7"/><path d="M2 10h20" stroke="currentColor" stroke-width="1.7"/></svg>' },
    { id: 'paypal', name: 'PayPal', note: 'Balance or linked account', icon: '<svg viewBox="0 0 24 24" fill="none"><path d="M6 20 9.5 4h5.2a3.8 3.8 0 0 1 0 7.6h-4.3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M5.5 15.5h4.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>' },
    { id: 'apple_pay', name: 'Apple Pay', note: 'Pay with your Apple wallet', icon: '<svg viewBox="0 0 24 24" fill="none"><path d="M16 12.6c0-2 1.6-3 1.7-3.1-.9-1.4-2.4-1.6-2.9-1.6-1.2-.1-2.4.7-3 .7-.6 0-1.6-.7-2.6-.7-1.4 0-2.6.8-3.3 2-.7 1.2-.4 3.5.9 4.7.6.6 1.3 1.2 2.2 1.2.8 0 1.2-.5 2.2-.5 1 0 1.3.5 2.2.5.9 0 1.5-.6 2.1-1.2.7-.8 1-1.7 1.1-1.8-.1 0-1.6-.8-1.6-2.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M14.5 6.5c.5-.6.8-1.5.7-2.3-.8 0-1.7.5-2.2 1.1-.5.5-.9 1.4-.8 2.2.9.1 1.8-.4 2.3-1Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>' },
    { id: 'google_pay', name: 'Google Pay', note: 'Pay with your Google wallet', icon: '<svg viewBox="0 0 24 24" fill="none"><path d="M20 12.2c0-.7-.1-1.4-.2-2H12v3.8h4.5a3.9 3.9 0 0 1-1.7 2.5v2h2.8c1.6-1.5 2.4-3.7 2.4-6.3Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M12 21c2.4 0 4.4-.8 5.9-2.1l-2.8-2c-.8.5-1.8.8-3.1.8-2.4 0-4.4-1.6-5.1-3.7H4v2C5.6 19 8.6 21 12 21Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M6.9 14c-.2-.6-.3-1.3-.3-2s.1-1.4.3-2V8H4a9 9 0 0 0 0 8l2.9-2Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M12 6.3c1.3 0 2.5.4 3.4 1.3L17.3 5C15.8 3.7 14 3 12 3 8.6 3 5.6 5 4 8l2.9 2C7.6 7.9 9.6 6.3 12 6.3Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>' },
    { id: 'bank_transfer', name: 'Bank transfer', note: 'Pay directly from your bank', icon: '<svg viewBox="0 0 24 24" fill="none"><path d="m3 10 9-6 9 6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M5 10v9m5-9v9m4-9v9m5-9v9M3 21h18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>' },
    { id: 'cash', name: 'Cash on delivery', note: 'Pay when the item arrives', icon: '<svg viewBox="0 0 24 24" fill="none"><rect x="2" y="6" width="20" height="12" rx="2.5" stroke="currentColor" stroke-width="1.7"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.7"/><path d="M5 12h.01M19 12h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>' }
  ];

  async function initCheckout() {
    var host = document.getElementById('checkout-app');
    var id = new URLSearchParams(location.search).get('id');
    if (!id) { host.innerHTML = '<div class="notice notice--error">No item was selected. <a href="browse.html">Browse listings</a> to find one.</div>'; return; }
    if (!currentUser) {
      location.href = 'auth.html?next=' + encodeURIComponent('checkout.html?id=' + encodeURIComponent(id));
      return;
    }

    var listing;
    try { listing = await api('/api/listings/' + encodeURIComponent(id)); }
    catch (error) { host.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; return; }

    if (listing.seller && listing.seller.id === currentUser.id) {
      host.innerHTML = '<div class="notice notice--error">You can’t buy your own listing. <a href="dashboard.html">Manage it here</a>.</div>';
      return;
    }
    if (listing.status !== 'active' || (listing.listing_type !== 'sale' && listing.listing_type !== 'both')) {
      host.innerHTML = '<div class="notice notice--error">This listing isn’t available for purchase. <a href="listing.html?id=' + esc(listing.id) + '">View the listing</a>.</div>';
      return;
    }

    var live = false;
    try { live = !!(await api('/api/health')).stripe; } catch (error) { live = false; }

    var image = (listing.images || [])[0];
    var seller = listing.seller || {};
    var methods = PAY_METHODS.map(function (method, index) {
      return '<label class="checkout-pay" style="animation-delay:' + (index * 0.04) + 's">' +
        '<input type="radio" name="payment_method" value="' + method.id + '"' + (index === 0 ? ' checked' : '') + '>' +
        '<span class="pay-icon" aria-hidden="true">' + method.icon + '</span>' +
        '<span class="pay-copy"><strong>' + method.name + '</strong><small>' + method.note + '</small></span>' +
        '<span class="pay-check" aria-hidden="true">✓</span></label>';
    }).join('');

    host.innerHTML = '<form class="checkout-card" id="checkout-form">' +
      '<div class="checkout-step"><span class="checkout-step-num">1</span><h2>Choose a payment method</h2></div>' +
      '<div class="checkout-pay-grid" role="radiogroup" aria-label="Payment method">' + methods + '</div>' +
      '<p class="checkout-note">' + (live
        ? 'Card payments are processed securely by Stripe. The other methods are recorded as manual/demo payments.'
        : 'Demo payment mode — no real money moves. Choose any method to place a test order.') + '</p>' +
      '<div class="checkout-divider"></div>' +
      '<div class="checkout-step"><span class="checkout-step-num">2</span><h2>Where should we send updates?</h2></div>' +
      '<div class="field-row">' +
        '<div class="field"><label for="co-name">Your name</label><input id="co-name" name="buyer_name" value="' + esc(currentUser.name) + '" required></div>' +
        '<div class="field"><label for="co-email">Email</label><input id="co-email" name="buyer_email" type="email" value="' + esc(currentUser.email) + '" required></div>' +
      '</div>' +
      '<div class="checkout-actions"><button class="btn" type="submit" data-checkout-submit>Pay ' + esc(money(listing.price)) + ' <span aria-hidden="true">→</span></button>' +
        '<a class="checkout-back" href="listing.html?id=' + esc(listing.id) + '">← Back to item</a></div>' +
      '</form>' +
      '<aside class="checkout-card checkout-card--summary">' +
        '<div class="checkout-step"><span class="checkout-step-num">✦</span><h2>Order summary</h2></div>' +
        '<div class="co-summary-item">' + (image ? '<img src="' + esc(image) + '" alt="">' : '<span class="co-thumb" aria-hidden="true">✦</span>') +
          '<span><h3>' + esc(listing.title) + '</h3><p>Sold by ' + esc(seller.name || 'Community member') + '</p><p>' + esc(listing.condition || 'Good') + ' · ' + esc(listing.category || 'Item') + '</p></span></div>' +
        '<div class="co-row"><span>Item price</span><strong>' + esc(money(listing.price)) + '</strong></div>' +
        '<div class="co-row"><span>Service fee</span><strong>$0.00</strong></div>' +
        '<div class="co-total"><span>Total</span><strong>' + esc(money(listing.price)) + '</strong></div>' +
        '<div class="co-trust"><span><b>✓</b> Buyer protection</span><span><b>✓</b> Order tracking</span><span><b>✓</b> Direct messaging</span></div>' +
      '</aside>';

    var form = document.getElementById('checkout-form');
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var selected = form.querySelector('input[name="payment_method"]:checked');
      var method = selected ? selected.value : 'card';
      var button = form.querySelector('[data-checkout-submit]');
      var original = button.innerHTML;
      button.disabled = true;
      button.textContent = 'Placing your order…';
      try {
        var result = await api('/api/listings/' + listing.id + '/buy', {
          method: 'POST',
          body: {
            payment_method: method,
            buyer_name: document.getElementById('co-name').value.trim(),
            buyer_email: document.getElementById('co-email').value.trim()
          }
        });
        if (result.checkout_url) { location.href = result.checkout_url; return; }
        var label = (PAY_METHODS.find(function (item) { return item.id === method; }) || {}).name || method;
        toast('Order placed with ' + label + '. Opening your dashboard…');
        location.href = 'dashboard.html?payment=success';
      } catch (error) {
        toast(error.message);
        button.disabled = false;
        button.innerHTML = original;
      }
    });
  }

  /* ---------- shared rendering ---------- */

  function listingCard(item) {
    var images = item.images || [];
    var image = images.length
      ? '<img src="' + esc(images[0]) + '" alt="' + esc(item.title) + '">'
      : '<div class="no-image" aria-hidden="true">✦</div>';
    var seller = item.seller || {};
    var badges = '<span class="badge badge--accent">' + esc(item.condition || 'Good') + '</span>';
    if (item.listing_type === 'trade') badges += '<span class="badge badge--dark">Trade</span>';
    if (item.listing_type === 'both') badges += '<span class="badge badge--dark">Sale or trade</span>';
    if (item.status && item.status !== 'active') badges += '<span class="badge badge--muted">' + esc(item.status) + '</span>';

    return '<article class="listing-card"><a class="listing-image" href="listing.html?id=' + esc(item.id) + '">' + image +
      '<span class="card-badges">' + badges + '</span></a>' +
      '<div class="listing-body"><h3><a href="listing.html?id=' + esc(item.id) + '">' + esc(item.title) + '</a></h3>' +
      '<div class="listing-price">' + money(item.price) + '</div>' +
      '<div class="listing-meta"><span class="seller-mini"><b style="background:' + esc(seller.avatar_color || '#3f7d4f') + '">' + esc(initials(seller.name)) + '</b><span>' + esc(seller.name || 'Member') + '</span></span>' +
      '<span>' + esc(timeAgo(item.created_at)) + '</span></div></div></article>';
  }

  function renderListings(container, items, append) {
    if (!container) return;
    var html = items.length ? items.map(listingCard).join('')
      : '<div class="empty-state"><span aria-hidden="true">⌕</span><h3>No listings found</h3><p>Try changing your filters or check back soon.</p><a class="text-link" href="sell.html">Be the first to list something →</a></div>';
    if (append) container.insertAdjacentHTML('beforeend', html);
    else container.innerHTML = html;
  }

  async function loadCategories() {
    if (categoriesCache) return categoriesCache;
    categoriesCache = await api('/api/categories');
    ['home-search-category', 'f-category', 's-category'].forEach(function (id) {
      var select = document.getElementById(id);
      if (!select) return;
      while (select.options.length > 1) select.remove(select.options.length - 1);
      categoriesCache.forEach(function (category) {
        var option = document.createElement('option');
        option.value = category;
        option.textContent = category;
        select.appendChild(option);
      });
    });
    return categoriesCache;
  }

  function updateAuthLink() {
    var link = document.getElementById('auth-link');
    var signup = document.getElementById('signup-link');
    if (signup) {
      var item = signup.closest('li') || signup;
      item.hidden = Boolean(currentUser);
    }
    if (!link) return;
    if (currentUser) { link.textContent = 'Hi, ' + (currentUser.name || 'member').split(' ')[0]; link.href = 'dashboard.html'; }
    else { link.textContent = 'Log in'; link.href = 'auth.html'; }
  }

  /* ---------- page: home ---------- */

  async function initHome() {
    var grid = document.getElementById('category-grid');
    if (grid && categoriesCache) {
      var icons = ['▣', '⌂', '♕', '✿', '◎', '▤', '✧', '◈'];
      grid.innerHTML = categoriesCache.map(function (category, index) {
        return '<a class="category-tile" href="browse.html?category=' + encodeURIComponent(category) + '">' +
          '<span class="category-icon" aria-hidden="true">' + icons[index % icons.length] + '</span>' +
          '<span><strong>' + esc(category) + '</strong><small>Explore listings →</small></span></a>';
      }).join('');
    }

    var featured = document.getElementById('featured-listings');
    if (featured) {
      try {
        var data = await api('/api/listings?limit=8&sort=newest');
        renderListings(featured, data.items);
      } catch (error) { featured.innerHTML = '<div class="empty-state"><p>' + esc(error.message) + '</p></div>'; }
    }

    var advanced = document.getElementById('home-advanced-filters');
    var filterToggle = document.getElementById('home-filter-toggle');
    if (filterToggle && advanced) {
      filterToggle.addEventListener('click', function () {
        var open = advanced.hidden;
        advanced.hidden = !open;
        filterToggle.setAttribute('aria-expanded', String(open));
        filterToggle.classList.toggle('is-active', open);
      });
    }

    var form = document.getElementById('home-search');
    if (form) form.addEventListener('submit', function (event) {
      event.preventDefault();
      var params = new URLSearchParams();
      var fields = {
        search: 'home-search-input', category: 'home-search-category', type: 'h-type',
        condition: 'h-condition', min: 'h-min', max: 'h-max', sort: 'h-sort'
      };
      Object.keys(fields).forEach(function (key) {
        var input = document.getElementById(fields[key]);
        var value = input ? input.value.trim() : '';
        if (value && !(key === 'sort' && value === 'newest')) params.set(key, value);
      });
      location.href = 'browse.html' + (params.toString() ? '?' + params.toString() : '');
    });
  }

  /* ---------- page: browse ---------- */

  async function initBrowse() {
    var form = document.getElementById('filter-form');
    var grid = document.getElementById('results-grid');
    var count = document.getElementById('results-count');
    var more = document.getElementById('load-more');
    var offset = 0;
    var total = 0;

    var params = new URLSearchParams(location.search);
    document.getElementById('f-search').value = params.get('search') || '';
    document.getElementById('f-type').value = params.get('type') || '';
    document.getElementById('f-condition').value = params.get('condition') || '';
    document.getElementById('f-min').value = params.get('min') || '';
    document.getElementById('f-max').value = params.get('max') || '';
    document.getElementById('f-sort').value = params.get('sort') || 'newest';
    if (categoriesCache && params.get('category')) document.getElementById('f-category').value = params.get('category');

    function buildQuery() {
      var query = new URLSearchParams();
      var fields = { search: 'f-search', category: 'f-category', type: 'f-type', condition: 'f-condition', min: 'f-min', max: 'f-max', sort: 'f-sort' };
      Object.keys(fields).forEach(function (key) {
        var value = document.getElementById(fields[key]).value.trim();
        if (value && !(key === 'sort' && value === 'newest')) query.set(key, value);
      });
      return query;
    }

    var filterToggle = document.getElementById('filter-toggle');
    var filterCount = document.getElementById('filter-count');
    function updateFilterCount() {
      if (!filterCount) return;
      var count = Array.from(buildQuery().keys()).length;
      filterCount.textContent = String(count);
      filterCount.hidden = count === 0;
    }
    if (filterToggle && form) {
      filterToggle.addEventListener('click', function () {
        var open = form.hidden;
        form.hidden = !open;
        filterToggle.setAttribute('aria-expanded', String(open));
      });
    }

    async function load(append) {
      var query = buildQuery();
      query.set('limit', '12');
      query.set('offset', String(offset));
      try {
        var data = await api('/api/listings?' + query.toString());
        total = data.total;
        renderListings(grid, data.items, append);
        if (count) count.textContent = data.total + (data.total === 1 ? ' listing found' : ' listings found');
        updateFilterCount();
        if (more) more.hidden = offset + data.items.length >= total;
      } catch (error) {
        if (!append) grid.innerHTML = '<div class="empty-state"><p>' + esc(error.message) + '</p></div>';
        toast(error.message);
      }
    }

    if (form) form.addEventListener('submit', function (event) {
      event.preventDefault();
      offset = 0;
      var query = buildQuery();
      history.replaceState(null, '', 'browse.html' + (query.toString() ? '?' + query.toString() : ''));
      updateFilterCount();
      load(false);
    });

    var reset = document.getElementById('reset-filters');
    if (reset) reset.addEventListener('click', function () {
      form.reset();
      document.getElementById('f-sort').value = 'newest';
      document.getElementById('f-category').value = '';
      offset = 0;
      history.replaceState(null, '', 'browse.html');
      updateFilterCount();
      load(false);
    });

    if (more) more.addEventListener('click', function () { offset += 12; load(true); });
    await load(false);
  }

  /* ---------- page: listing detail ---------- */

  async function initListing() {
    var id = new URLSearchParams(location.search).get('id');
    var container = document.getElementById('listing-detail');
    if (!id) { container.innerHTML = '<div class="empty-state"><h3>Listing not found</h3></div>'; return; }

    var listing;
    try { listing = await api('/api/listings/' + encodeURIComponent(id)); }
    catch (error) { container.innerHTML = '<div class="empty-state"><p>' + esc(error.message) + '</p></div>'; return; }

    var seller = listing.seller || {};
    var images = listing.images || [];
    var isOwner = currentUser && seller.id === currentUser.id;
    var crumb = document.getElementById('crumb-title');
    if (crumb) crumb.textContent = listing.title;

    // Keep search engines and social previews in sync with the listing shown.
    var summary = String(listing.description || '').replace(/\s+/g, ' ').trim().slice(0, 155);
    var seoTitle = listing.title + ' — Meridian Market';
    function setMeta(selector, value) {
      var element = document.querySelector(selector);
      if (element) element.setAttribute('content', value);
    }
    document.title = seoTitle;
    setMeta('meta[name="description"]', summary);
    setMeta('meta[property="og:title"]', seoTitle);
    setMeta('meta[property="og:description"]', summary);
    setMeta('meta[property="og:url"]', location.href);
    setMeta('meta[property="og:image"]', images[0] || location.origin + '/assets/og-image.png');
    setMeta('meta[name="twitter:title"]', seoTitle);
    setMeta('meta[name="twitter:description"]', summary);
    setMeta('meta[name="twitter:image"]', images[0] || location.origin + '/assets/og-image.png');
    var canonicalLink = document.querySelector('link[rel="canonical"]');
    if (canonicalLink) canonicalLink.href = location.origin + location.pathname + '?id=' + encodeURIComponent(id);
    var productLd = document.createElement('script');
    productLd.type = 'application/ld+json';
    productLd.textContent = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: listing.title,
      description: summary,
      image: images[0] || location.origin + '/assets/og-image.png',
      category: listing.category,
      brand: {'@type': 'Brand', name: listing.category},
      offers: {
        '@type': 'Offer',
        price: Number(listing.price || 0).toFixed(2),
        priceCurrency: 'USD',
        availability: listing.status === 'active' ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
        url: location.href
      }
    });
    document.head.appendChild(productLd);

    var imageHtml = images.length
      ? '<img src="' + esc(images[0]) + '" alt="' + esc(listing.title) + '">'
      : '<div class="no-image" aria-hidden="true">✦</div>';
    var thumbs = images.length > 1 ? '<div class="gallery-thumbs">' + images.map(function (url, index) {
      return '<button type="button" class="' + (index === 0 ? 'is-active' : '') + '" data-image="' + esc(url) + '" aria-label="View photo ' + (index + 1) + '"><img src="' + esc(url) + '" alt=""></button>';
    }).join('') + '</div>' : '';

    var badges = '<span class="badge badge--accent">' + esc(listing.condition) + '</span>' +
      '<span class="badge">' + esc(listing.category) + '</span>';
    if (listing.listing_type === 'trade') badges += '<span class="badge badge--dark">For trade</span>';
    if (listing.listing_type === 'both') badges += '<span class="badge badge--dark">Sale or trade</span>';
    if (listing.status !== 'active') badges += '<span class="badge badge--muted">' + esc(listing.status) + '</span>';

    var tradeCallout = (listing.listing_type === 'trade' || listing.listing_type === 'both') && listing.trade_for
      ? '<div class="trade-callout"><strong>Open to trades</strong><p>' + esc(listing.trade_for) + '</p></div>' : '';

    var descriptionHtml = '<div class="detail-description detail-description--under-image">' +
      '<h2>About this item</h2><p>' + esc(listing.description) + '</p></div>';

    var specs = listing.specs || [];
    var specsHtml = '';
    if (specs.length) {
      var specRows = specs.map(function (spec) {
        return '<div class="spec-row"><dt>' + esc(spec.label || 'Detail') + '</dt><dd>' + esc(spec.value) + '</dd></div>';
      }).join('');
      specsHtml = '<section class="spec-section">' +
        '<button type="button" class="spec-toggle" data-spec-toggle aria-expanded="false" aria-controls="spec-panel">' +
          '<span class="spec-toggle-icon" aria-hidden="true">✦</span>' +
          '<span class="spec-toggle-label"><strong>Product specifications</strong><small>' + specs.length + ' details</small></span>' +
          '<span class="spec-chevron" aria-hidden="true">⌄</span>' +
        '</button>' +
        '<dl class="spec-panel" id="spec-panel" hidden>' + specRows + '</dl>' +
      '</section>';
    }

    var actions = '';
    if (!isOwner && listing.status === 'active') {
      if ((listing.listing_type === 'sale' || listing.listing_type === 'both') && Number(listing.price) > 0)
        actions += '<button type="button" class="btn" data-detail-action="buy">Buy now</button>';
      if (listing.listing_type === 'trade' || listing.listing_type === 'both')
        actions += '<button type="button" class="btn btn--ghost" data-detail-action="trade">Propose a trade</button>';
      actions += '<button type="button" class="btn btn--ghost" data-detail-action="message">Message seller</button>';
    } else if (isOwner) {
      actions += '<a class="btn" href="dashboard.html">Manage this listing</a>';
    } else {
      actions += '<div class="notice notice--error">This listing is no longer available.</div>';
    }

    container.innerHTML = '<div class="detail-grid"><div><div class="gallery-main" id="gallery-main">' + imageHtml + '</div>' + thumbs + descriptionHtml + '</div>' +
      '<div class="detail-info"><div class="detail-badges">' + badges + '</div><h1>' + esc(listing.title) + '</h1>' +
      '<div class="detail-price">' + money(listing.price) + '</div>' +
      '<p class="muted">Listed ' + esc(timeAgo(listing.created_at)) + ' · ' + esc(listing.views || 0) + ' views</p>' +
      tradeCallout + '<div class="detail-actions">' + actions + '</div>' +
      '<div class="detail-meta"><div><span>Condition</span><strong>' + esc(listing.condition) + '</strong></div>' +
      '<div><span>Category</span><strong>' + esc(listing.category) + '</strong></div>' +
      '<div><span>Type</span><strong>' + esc(listing.listing_type === 'both' ? 'Sale or trade' : listing.listing_type) + '</strong></div>' +
      '<div><span>Availability</span><strong>' + esc(listing.status) + '</strong></div></div>' +
      specsHtml +
      '<div class="seller-card"><span class="avatar" style="background:' + esc(seller.avatar_color || '#3f7d4f') + '">' + esc(initials(seller.name)) + '</span>' +
      '<span><strong>' + esc(seller.name || 'Member') + '</strong><small>' + esc(seller.location || 'Community member') + '</small></span>' +
      (isOwner ? '' : '<button type="button" class="btn btn--ghost" data-detail-action="message">Contact</button>') + '</div>' +
      (isOwner ? '' : '<button type="button" class="report-link" data-detail-action="report">Report this listing</button>') +
      '</div></div>';

    document.querySelectorAll('.gallery-thumbs button').forEach(function (button) {
      button.addEventListener('click', function () {
        document.getElementById('gallery-main').innerHTML = '<img src="' + button.dataset.image + '" alt="' + esc(listing.title) + '">';
        document.querySelectorAll('.gallery-thumbs button').forEach(function (item) { item.classList.remove('is-active'); });
        button.classList.add('is-active');
      });
    });

    var specToggle = container.querySelector('[data-spec-toggle]');
    if (specToggle) {
      specToggle.addEventListener('click', function () {
        var panel = container.querySelector('#spec-panel');
        if (!panel) return;
        var opening = panel.hidden;
        panel.hidden = !opening;
        specToggle.setAttribute('aria-expanded', String(opening));
      });
    }

    container.addEventListener('click', async function (event) {
      var button = event.target.closest('[data-detail-action]');
      if (!button) return;
      var action = button.dataset.detailAction;

      if (action === 'buy') {
        if (!requireLogin()) return;
        location.href = 'checkout.html?id=' + encodeURIComponent(listing.id);
        return;
      }

      if (action === 'message') {
        if (!requireLogin()) return;
        try {
          var conversation = await api('/api/conversations', { method: 'POST', body: { listing_id: listing.id, recipient_id: seller.id } });
          location.href = 'messages.html?conversation=' + conversation.id;
        } catch (error) { toast(error.message); }
        return;
      }

      if (action === 'trade') {
        if (!requireLogin()) return;
        var mine;
        try { mine = await api('/api/me/listings'); }
        catch (error) { toast(error.message); return; }
        var available = (mine || []).filter(function (item) { return item.status === 'active' && item.id !== listing.id; });
        if (!available.length) {
          toast('List an item of your own first, then propose a trade.');
          setTimeout(function () { location.href = 'sell.html'; }, 900);
          return;
        }
        var options = available.map(function (item) { return '<option value="' + esc(item.id) + '">' + esc(item.title) + '</option>'; }).join('');
        showModal('Propose a trade', '<div class="field"><label for="trade-item">Your item</label><select id="trade-item">' + options + '</select></div>' +
          '<div class="field"><label for="trade-message">Message</label><textarea id="trade-message" rows="4" placeholder="What would you like to trade?"></textarea></div>', 'Send offer', async function (modal, close) {
          var offered = modal.querySelector('#trade-item').value;
          var message = modal.querySelector('#trade-message').value;
          await api('/api/trades', { method: 'POST', body: { listing_id: listing.id, offered_listing_id: Number(offered), message: message } });
          close(); toast('Trade offer sent.');
        });
        return;
      }

      if (action === 'report') {
        if (!requireLogin()) return;
        showModal('Report this listing', '<div class="field"><label for="report-reason">Reason</label><textarea id="report-reason" rows="4" placeholder="Tell us what seems wrong."></textarea></div>', 'Submit report', async function (modal, close) {
          var reason = modal.querySelector('#report-reason').value.trim();
          if (!reason) { toast('Please add a reason.'); return; }
          await api('/api/listings/' + listing.id + '/report', { method: 'POST', body: { reason: reason } });
          close(); toast('Thanks — your report was submitted.');
        });
      }
    });

    try {
      var related = await api('/api/listings?category=' + encodeURIComponent(listing.category) + '&limit=5');
      var others = related.items.filter(function (item) { return item.id !== listing.id; }).slice(0, 4);
      if (others.length) {
        document.getElementById('related-section').hidden = false;
        renderListings(document.getElementById('related-listings'), others);
      }
    } catch (error) { /* related listings are optional */ }
  }

  /* ---------- page: sell ---------- */

  async function initSell() {
    if (!requireLogin()) return;
    var form = document.getElementById('sell-form');
    var previews = document.getElementById('image-previews');
    var imagesError = document.getElementById('images-error');
    var images = [];

    var specsInput = document.getElementById('s-specs');
    var specsCount = document.getElementById('specs-count');
    function updateSpecsCount() {
      if (!specsCount || !specsInput) return;
      var lines = specsInput.value.split(/\r?\n/).filter(function (line) { return line.trim(); }).length;
      specsCount.textContent = Math.min(lines, 24) + ' / 24';
      specsCount.classList.toggle('is-full', lines > 24);
    }
    if (specsInput) {
      specsInput.addEventListener('input', updateSpecsCount);
      updateSpecsCount();
    }

    document.querySelectorAll('input[name="listing_type"]').forEach(function (radio) {
      radio.addEventListener('change', function () {
        var field = document.getElementById('trade-for-field');
        field.hidden = radio.value === 'sale' && document.querySelector('input[name="listing_type"]:checked').value === 'sale';
      });
    });

    var fileInput = document.getElementById('s-images');
    fileInput.addEventListener('change', function () {
      Array.from(fileInput.files).forEach(function (file) {
        if (images.length >= 6) { toast('You can add up to 6 photos.'); return; }
        if (!file.type.startsWith('image/')) { toast('Only image files are supported.'); return; }
        if (file.size > 2 * 1024 * 1024) { toast('Images must be under 2 MB.'); return; }
        var reader = new FileReader();
        reader.onload = function () {
          if (images.length >= 6) return;
          images.push(String(reader.result));
          renderPreviews();
        };
        reader.readAsDataURL(file);
      });
    });

    function renderPreviews() {
      previews.innerHTML = images.map(function (url, index) {
        return '<div class="preview"><img src="' + esc(url) + '" alt="Preview ' + (index + 1) + '"><button type="button" data-remove="' + index + '" aria-label="Remove photo">×</button></div>';
      }).join('');
      if (imagesError) imagesError.textContent = images.length ? '' : 'Add at least one photo of your product.';
    }
    previews.addEventListener('click', function (event) {
      var button = event.target.closest('[data-remove]');
      if (!button) return;
      images.splice(Number(button.dataset.remove), 1);
      renderPreviews();
    });

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var status = document.getElementById('sell-status');
      status.textContent = '';
      if (!images.length) {
        if (imagesError) imagesError.textContent = 'Add at least one photo of your product.';
        status.classList.remove('is-success');
        status.textContent = 'A product photo is required before you can publish.';
        var zone = form.querySelector('.upload-zone');
        if (zone && zone.scrollIntoView) zone.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      var type = form.querySelector('input[name="listing_type"]:checked').value;
      var payload = {
        title: document.getElementById('s-title').value.trim(),
        description: document.getElementById('s-description').value.trim(),
        category: document.getElementById('s-category').value,
        condition: document.getElementById('s-condition').value,
        price: Number(document.getElementById('s-price').value || 0),
        listing_type: type,
        trade_for: document.getElementById('s-trade-for').value.trim(),
        specs: document.getElementById('s-specs').value.trim(),
        images: images
      };
      var button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        var listing = await api('/api/listings', { method: 'POST', body: payload });
        status.classList.add('is-success');
        status.textContent = 'Your listing is live!';
        toast('Listing published.');
        notifyFormspree({
          _subject: 'New Meridian Market listing: ' + payload.title,
          _gotcha: '',
          title: payload.title,
          category: payload.category,
          condition: payload.condition,
          price: money(payload.price),
          listing_type: payload.listing_type,
          trade_for: payload.trade_for,
          description: payload.description,
          specs: payload.specs,
          seller: currentUser ? currentUser.name : '',
          seller_email: currentUser ? currentUser.email : '',
          listing_url: location.origin + '/listing.html?id=' + listing.id
        });
        setTimeout(function () { location.href = 'listing.html?id=' + listing.id; }, 700);
      } catch (error) {
        status.classList.remove('is-success');
        status.textContent = error.message;
        button.disabled = false;
      }
    });
  }

  /* ---------- page: dashboard ---------- */

  async function initDashboard() {
    if (!requireLogin()) return;
    var name = document.getElementById('dash-name');
    if (name) name.textContent = (currentUser.name || 'friend').split(' ')[0];

    if (new URLSearchParams(location.search).get('payment') === 'success') {
      var banner = document.getElementById('payment-banner');
      if (banner) { banner.className = 'notice notice--success'; banner.textContent = 'Payment received. Your order is now being prepared by the seller.'; }
    }

    function thumb(item) {
      var image = (item.images || [])[0];
      return image ? '<img src="' + esc(image) + '" alt="">' : '<div class="no-image" aria-hidden="true">✦</div>';
    }

    async function loadListings() {
      var panel = document.getElementById('panel-listings');
      try {
        var items = await api('/api/me/listings');
        panel.innerHTML = '<div class="dash-toolbar"><h2>My listings</h2><a class="btn" href="sell.html">+ New listing</a></div>' +
          (items.length ? items.map(function (item) {
            return '<div class="item-row"><span class="row-thumb">' + thumb(item) + '</span><div class="row-main">' +
              '<h3><a href="listing.html?id=' + esc(item.id) + '">' + esc(item.title) + '</a>' + statusPill(item.status) + '</h3>' +
              '<p>' + money(item.price) + ' · ' + esc(item.views || 0) + ' views · listed ' + esc(timeAgo(item.created_at)) + '</p></div>' +
              '<div class="row-actions"><button class="btn btn--ghost" data-edit="' + esc(item.id) + '">Edit</button>' +
              '<button class="btn btn--ghost" data-remove="' + esc(item.id) + '">Remove</button></div></div>';
          }).join('') : '<div class="empty-state"><span>＋</span><h3>No listings yet</h3><p>Put something up for sale or trade.</p><a class="text-link" href="sell.html">Create a listing →</a></div>');

        panel.querySelectorAll('[data-edit]').forEach(function (button) {
          button.addEventListener('click', function () {
            var item = items.find(function (entry) { return String(entry.id) === button.dataset.edit; });
            if (!item) return;
            showModal('Edit listing', '<div class="field"><label>Title</label><input id="edit-title" value="' + esc(item.title) + '"></div>' +
              '<div class="field"><label>Price ($)</label><input id="edit-price" type="number" min="0" step="0.01" value="' + esc(item.price) + '"></div>' +
              '<div class="field"><label>Description</label><textarea id="edit-description" rows="4">' + esc(item.description) + '</textarea></div>' +
              '<div class="field"><label>Product specifications <small>(optional, up to 24)</small></label><textarea id="edit-specs" rows="6" placeholder="Brand: Canon">' +
                (item.specs || []).map(function (spec) { return esc((spec.label ? spec.label + ': ' : '') + spec.value); }).join('\n') +
              '</textarea><small class="field-hint">One detail per line as “Label: value” — up to 24 details.</small></div>' +
              '<div class="field"><label>Status</label><select id="edit-status">' +
                ['active', 'sold', 'traded'].map(function (status) {
                  return '<option' + (status === (item.status === 'removed' ? 'active' : item.status) ? ' selected' : '') + '>' + status + '</option>';
                }).join('') + '</select></div>', 'Save changes', async function (modal, close) {
              var select = modal.querySelector('#edit-status');
              await api('/api/listings/' + item.id, { method: 'PATCH', body: {
                title: modal.querySelector('#edit-title').value,
                price: Number(modal.querySelector('#edit-price').value),
                description: modal.querySelector('#edit-description').value,
                specs: modal.querySelector('#edit-specs').value.trim(),
                status: select.value
              } });
              close(); toast('Listing updated.'); loadListings();
            });
          });
        });

        panel.querySelectorAll('[data-remove]').forEach(function (button) {
          button.addEventListener('click', function () {
            showModal('Remove listing', '<p>This will take the listing down. This can’t be undone.</p>', 'Remove', async function (modal, close) {
              await api('/api/listings/' + button.dataset.remove, { method: 'DELETE' });
              close(); toast('Listing removed.'); loadListings();
            });
          });
        });
      } catch (error) { panel.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; }
    }

    async function loadOrders() {
      var panel = document.getElementById('panel-orders');
      try {
        var orders = await api('/api/orders');
        panel.innerHTML = '<div class="dash-toolbar"><h2>Orders</h2></div>' + (orders.length ? orders.map(function (order) {
          var isBuyer = currentUser && order.buyer_id === currentUser.id;
          var other = order.other_party || (isBuyer ? 'Seller' : 'Buyer');
          var image = order.listing_image;
          var actions = '';
          if (order.status === 'paid' && !isBuyer) actions = '<button class="btn" data-order="' + esc(order.id) + '" data-status="shipped">Mark shipped</button>';
          if (order.status === 'shipped' && isBuyer) actions = '<button class="btn" data-order="' + esc(order.id) + '" data-status="completed">Mark complete</button>';
          if (order.status === 'awaiting_payment' || order.status === 'paid')
            actions += '<button class="btn btn--ghost" data-order="' + esc(order.id) + '" data-status="cancelled">Cancel</button>';
          return '<div class="item-row"><span class="row-thumb">' + (image ? '<img src="' + esc(image) + '" alt="">' : '<div class="no-image">✦</div>') + '</span>' +
            '<div class="row-main"><h3>' + esc(order.listing_title || ('Order #' + order.id)) + statusPill(order.status) + '</h3>' +
            '<p>' + money(order.amount) + ' · ' + esc(order.payment_method_label || 'Card') + ' · ' + (isBuyer ? 'From ' : 'To ') + esc(other) + ' · ' + esc(timeAgo(order.created_at)) + '</p></div>' +
            '<div class="row-actions">' + actions + '</div></div>';
        }).join('') : '<div class="empty-state"><h3>No orders yet</h3><p>When you buy or sell something, it will appear here.</p><a class="text-link" href="browse.html">Browse listings →</a></div>');

        panel.querySelectorAll('[data-order]').forEach(function (button) {
          button.addEventListener('click', async function () {
            try {
              await api('/api/orders/' + button.dataset.order, { method: 'PATCH', body: { status: button.dataset.status } });
              toast('Order updated.'); loadOrders();
            } catch (error) { toast(error.message); }
          });
        });
      } catch (error) { panel.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; }
    }

    async function loadTrades() {
      var panel = document.getElementById('panel-trades');
      try {
        var trades = await api('/api/trades');
        panel.innerHTML = '<div class="dash-toolbar"><h2>Trade offers</h2></div>' + (trades.length ? trades.map(function (trade) {
          var mine = trade.offered_listing || {};
          var theirs = trade.listing || {};
          var isRecipient = currentUser && trade.to_user_id === currentUser.id;
          var actions = '';
          if (isRecipient && trade.status === 'pending') {
            actions = '<button class="btn" data-trade="' + esc(trade.id) + '" data-action="accept">Accept</button>' +
              '<button class="btn btn--ghost" data-trade="' + esc(trade.id) + '" data-action="decline">Decline</button>';
          } else if (!isRecipient && trade.status === 'pending') {
            actions = '<button class="btn btn--ghost" data-trade="' + esc(trade.id) + '" data-action="cancel">Cancel offer</button>';
          }
          return '<div class="item-row"><span class="row-thumb">' + thumb(mine) + '</span><div class="row-main">' +
            '<h3>' + esc(mine.title || 'Your item') + ' ⇄ ' + esc(theirs.title || 'Their item') + statusPill(trade.status) + '</h3>' +
            '<p>' + esc(trade.message || 'Trade offer') + ' · ' + esc(timeAgo(trade.created_at)) + '</p></div>' +
            '<div class="row-actions">' + actions + '</div></div>';
        }).join('') : '<div class="empty-state"><h3>No trade offers</h3><p>Propose a trade from any listing marked for exchange.</p><a class="text-link" href="browse.html?type=trade">Find trade listings →</a></div>');

        panel.querySelectorAll('[data-trade]').forEach(function (button) {
          button.addEventListener('click', async function () {
            try {
              await api('/api/trades/' + button.dataset.trade, { method: 'PATCH', body: { action: button.dataset.action } });
              toast('Trade updated.'); loadTrades(); loadListings();
            } catch (error) { toast(error.message); }
          });
        });
      } catch (error) { panel.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; }
    }

    function loadProfile() {
      var panel = document.getElementById('panel-profile');
      panel.innerHTML = '<div class="profile-card"><span class="avatar" style="background:' + esc(currentUser.avatar_color || '#3f7d4f') + '">' + esc(initials(currentUser.name)) + '</span>' +
        '<div><h2>' + esc(currentUser.name) + '</h2><p>' + esc(currentUser.email) + '</p>' +
        '<p>' + esc(currentUser.location || 'No location set') + '</p>' + (currentUser.bio ? '<p>' + esc(currentUser.bio) + '</p>' : '') + '</div>' +
        '<button class="btn btn--ghost" id="logout-button">Log out</button></div>';
      document.getElementById('logout-button').addEventListener('click', async function () {
        try { await api('/api/auth/logout', { method: 'POST' }); location.href = 'market.html'; }
        catch (error) { toast(error.message); }
      });
    }

    var loaders = { listings: loadListings, orders: loadOrders, trades: loadTrades, profile: loadProfile };
    document.querySelectorAll('.dash-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        document.querySelectorAll('.dash-tab').forEach(function (item) { item.classList.remove('is-active'); item.setAttribute('aria-selected', 'false'); });
        tab.classList.add('is-active'); tab.setAttribute('aria-selected', 'true');
        Object.keys(loaders).forEach(function (key) { document.getElementById('panel-' + key).hidden = key !== tab.dataset.tab; });
        loaders[tab.dataset.tab]();
      });
    });
    await loadListings();
  }

  /* ---------- page: messages ---------- */

  async function initMessages() {
    if (!requireLogin()) return;
    var list = document.getElementById('conversation-list');
    var thread = document.getElementById('chat-thread');
    var empty = document.getElementById('chat-empty');
    var conversations = [];
    var activeId = Number(new URLSearchParams(location.search).get('conversation')) || null;

    function renderList() {
      list.innerHTML = conversations.length ? conversations.map(function (conversation) {
        var other = conversation.other_user || {};
        var last = conversation.last_message || {};
        return '<button type="button" class="conversation-item ' + (conversation.id === activeId ? 'is-active' : '') + '" data-conversation="' + esc(conversation.id) + '">' +
          '<span class="avatar" style="background:' + esc(other.avatar_color || '#3f7d4f') + '">' + esc(initials(other.name)) + '</span>' +
          '<span class="conv-copy"><strong>' + esc(other.name || 'Member') + '</strong><small>' + esc((conversation.listing && conversation.listing.title) || 'Conversation') + '</small>' +
          '<small>' + esc(last.body || 'No messages yet') + '</small></span>' +
          (conversation.unread ? '<span class="unread-dot" aria-label="Unread"></span>' : '') + '</button>';
      }).join('') : '<div class="loading-note" style="padding:24px">No conversations yet.</div>';

      list.querySelectorAll('[data-conversation]').forEach(function (button) {
        button.addEventListener('click', function () { openConversation(Number(button.dataset.conversation)); });
      });
    }

    async function openConversation(id) {
      activeId = id;
      history.replaceState(null, '', 'messages.html?conversation=' + id);
      renderList();
      try {
        var messages = await api('/api/conversations/' + id + '/messages');
        var conversation = conversations.find(function (item) { return item.id === id; }) || {};
        var other = conversation.other_user || {};
        empty.hidden = true; thread.hidden = false;
        thread.innerHTML = '<div class="chat-head"><span class="avatar" style="background:' + esc(other.avatar_color || '#3f7d4f') + '">' + esc(initials(other.name)) + '</span>' +
          '<span><strong>' + esc(other.name || 'Member') + '</strong><small>' + esc((conversation.listing && conversation.listing.title) || '') + '</small></span>' +
          (conversation.listing ? '<a href="listing.html?id=' + esc(conversation.listing.id) + '">View listing</a>' : '') + '</div>' +
          '<div class="chat-messages" id="chat-messages">' + (messages.length ? messages.map(function (message) {
            return '<div class="message ' + (currentUser && message.sender_id === currentUser.id ? 'message--mine' : '') + '">' + esc(message.body) +
              '<small>' + esc(timeAgo(message.created_at)) + '</small></div>';
          }).join('') : '<div class="loading-note">Say hello to get the conversation started.</div>') + '</div>' +
          '<form class="chat-form" id="chat-form"><input id="chat-input" type="text" maxlength="2000" placeholder="Write a message…" autocomplete="off" required><button class="btn" type="submit">Send</button></form>';
        var box = document.getElementById('chat-messages');
        box.scrollTop = box.scrollHeight;
        document.getElementById('chat-form').addEventListener('submit', async function (event) {
          event.preventDefault();
          var input = document.getElementById('chat-input');
          var body = input.value.trim();
          if (!body) return;
          input.value = '';
          try {
            var message = await api('/api/conversations/' + id + '/messages', { method: 'POST', body: { body: body } });
            box.insertAdjacentHTML('beforeend', '<div class="message message--mine">' + esc(message.body) + '<small>' + esc(timeAgo(message.created_at)) + '</small></div>');
            box.scrollTop = box.scrollHeight;
          } catch (error) { toast(error.message); input.value = body; }
        });
        conversation.unread = 0;
        renderList();
      } catch (error) { toast(error.message); }
    }

    try {
      conversations = await api('/api/conversations');
      renderList();
      if (activeId && conversations.some(function (item) { return item.id === activeId; })) openConversation(activeId);
    } catch (error) { list.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; }
  }

  /* ---------- page: auth ---------- */

  function initAuth() {
    var tabs = document.querySelectorAll('[data-auth-tab]');
    var loginForm = document.getElementById('login-form');
    var status = document.getElementById('auth-status');

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        if (tab.dataset.authTab === 'signup') {
          var next = new URLSearchParams(location.search).get('next');
          location.href = 'signup.html' + (next ? '?next=' + encodeURIComponent(next) : '');
          return;
        }
        tabs.forEach(function (item) { item.classList.remove('is-active'); item.setAttribute('aria-selected', 'false'); });
        tab.classList.add('is-active'); tab.setAttribute('aria-selected', 'true');
        loginForm.hidden = false;
        status.textContent = '';
      });
    });

    function submit(form, path, payload) {
      var button = form.querySelector('button[type="submit"]');
      button.disabled = true;
      api(path, { method: 'POST', body: payload }).then(function () {
        var next = new URLSearchParams(location.search).get('next') || 'dashboard.html';
        location.href = next;
      }).catch(function (error) {
        status.classList.add('is-error');
        status.textContent = error.message;
        button.disabled = false;
      });
    }

    loginForm.addEventListener('submit', function (event) {
      event.preventDefault();
      submit(loginForm, '/api/auth/login', {
        email: document.getElementById('login-email').value,
        password: document.getElementById('login-password').value
      });
    });

  }

  /* ---------- page: signup portal ---------- */

  function initSignup() {
    var form = document.getElementById('signup-form');
    if (!form) return;
    var status = document.getElementById('signup-status');
    var button = form.querySelector('[data-signup-submit]');

    function setStatus(message, isError) {
      if (!status) return;
      status.textContent = message || '';
      status.classList.toggle('is-error', Boolean(isError));
    }
    function setError(id, message) {
      var input = document.getElementById(id);
      var error = document.getElementById(id + '-error');
      if (error) error.textContent = message || '';
      if (input) {
        if (message) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
      }
      return !message;
    }

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      setStatus('');
      var name = document.getElementById('su-name').value.trim();
      var email = document.getElementById('su-email').value.trim();
      var password = document.getElementById('su-password').value;
      var confirm = document.getElementById('su-confirm').value;
      var valid = true;
      valid = setError('su-name', name ? '' : 'Please enter your name.') && valid;
      valid = setError('su-email', /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? '' : 'Please enter a valid email address.') && valid;
      valid = setError('su-password', password.length >= 8 ? '' : 'Use at least 8 characters.') && valid;
      valid = setError('su-confirm', password === confirm ? '' : 'Passwords do not match.') && valid;
      if (!valid) {
        setStatus('Please check the highlighted fields.', true);
        var first = form.querySelector('[aria-invalid="true"]');
        if (first) first.focus();
        return;
      }

      var original = button.innerHTML;
      button.disabled = true;
      button.textContent = 'Creating your account…';
      try {
        await api('/api/auth/register', { method: 'POST', body: { name: name, email: email, password: password } });
        await notifyFormspree({
          _subject: 'New Meridian Market signup: ' + name,
          _gotcha: '',
          name: name,
          email: email,
          source: 'signup portal',
          signup_url: location.href
        });
        var next = new URLSearchParams(location.search).get('next') || 'dashboard.html';
        toast('Welcome to Meridian Market!');
        location.href = next;
      } catch (error) {
        if (/email|account/i.test(error.message)) setError('su-email', error.message);
        setStatus(error.message, true);
        button.disabled = false;
        button.innerHTML = original;
      }
    });
  }

  /* ---------- page: admin ---------- */

  async function initAdmin() {
    var denied = document.getElementById('admin-denied');
    var content = document.getElementById('admin-content');
    if (!currentUser || !currentUser.is_admin) {
      denied.hidden = false; content.hidden = true; return;
    }

    async function loadStats() {
      try {
        var stats = await api('/api/admin/stats');
        document.getElementById('admin-stats').innerHTML = Object.keys(stats).map(function (key) {
          return '<div class="admin-stat"><strong>' + esc(stats[key]) + '</strong><span>' + esc(key.replace(/_/g, ' ')) + '</span></div>';
        }).join('');
      } catch (error) { toast(error.message); }
    }

    async function loadAdminListings() {
      var panel = document.getElementById('admin-panel-listings');
      try {
        var items = await api('/api/admin/listings');
        panel.innerHTML = '<div class="table-wrap"><table class="data-table"><thead><tr><th>Listing</th><th>Owner</th><th>Price</th><th>Status</th><th>Actions</th></tr></thead><tbody>' +
          items.map(function (item) {
            var owner = item.seller || item.owner || {};
            return '<tr><td><a href="listing.html?id=' + esc(item.id) + '">' + esc(item.title) + '</a></td><td>' + esc(owner.name || 'Member') + '</td><td>' + money(item.price) + '</td><td>' + statusPill(item.status) + '</td>' +
              '<td><div class="row-actions"><select data-admin-status="' + esc(item.id) + '"><option>active</option><option>sold</option><option>traded</option><option>removed</option></select>' +
              '<button class="btn btn--ghost" data-admin-remove="' + esc(item.id) + '">Remove</button></div></td></tr>';
          }).join('') + '</tbody></table></div>';
        panel.querySelectorAll('[data-admin-status]').forEach(function (select) {
          var item = items.find(function (entry) { return String(entry.id) === select.dataset.adminStatus; });
          if (item) select.value = item.status;
          select.addEventListener('change', async function () {
            try { await api('/api/admin/listings/' + select.dataset.adminStatus, { method: 'PATCH', body: { status: select.value } }); toast('Listing updated.'); }
            catch (error) { toast(error.message); }
          });
        });
        panel.querySelectorAll('[data-admin-remove]').forEach(function (button) {
          button.addEventListener('click', async function () {
            try { await api('/api/admin/listings/' + button.dataset.adminRemove, { method: 'PATCH', body: { status: 'removed' } }); toast('Listing removed.'); loadAdminListings(); loadStats(); }
            catch (error) { toast(error.message); }
          });
        });
      } catch (error) { panel.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; }
    }

    async function loadReports() {
      var panel = document.getElementById('admin-panel-reports');
      try {
        var reports = await api('/api/admin/reports');
        panel.innerHTML = reports.length ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>Listing</th><th>Reported by</th><th>Reason</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
          reports.map(function (report) {
            return '<tr><td>' + esc(report.listing_title || ('#' + report.listing_id)) + '</td><td>' + esc(report.reporter_name || 'Member') + '</td><td>' + esc(report.reason) + '</td><td>' + statusPill(report.status) + '</td><td>' +
              (report.status === 'open' ? '<button class="btn btn--ghost" data-resolve="' + esc(report.id) + '">Resolve</button>' : '—') + '</td></tr>';
          }).join('') + '</tbody></table></div>' : '<div class="empty-state"><h3>No reports</h3><p>Nothing needs review right now.</p></div>';
        panel.querySelectorAll('[data-resolve]').forEach(function (button) {
          button.addEventListener('click', async function () {
            try { await api('/api/admin/reports/' + button.dataset.resolve, { method: 'PATCH', body: { status: 'resolved' } }); toast('Report resolved.'); loadReports(); loadStats(); }
            catch (error) { toast(error.message); }
          });
        });
      } catch (error) { panel.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; }
    }

    async function loadUsers() {
      var panel = document.getElementById('admin-panel-users');
      try {
        var users = await api('/api/admin/users');
        panel.innerHTML = '<div class="table-wrap"><table class="data-table"><thead><tr><th>Name</th><th>Email</th><th>Joined</th><th>Role</th></tr></thead><tbody>' +
          users.map(function (user) {
            return '<tr><td>' + esc(user.name) + '</td><td>' + esc(user.email) + '</td><td>' + esc(timeAgo(user.created_at)) + '</td><td>' + (user.is_admin ? 'Admin' : 'Member') + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      } catch (error) { panel.innerHTML = '<div class="notice notice--error">' + esc(error.message) + '</div>'; }
    }

    var loaders = { listings: loadAdminListings, reports: loadReports, users: loadUsers };
    document.querySelectorAll('[data-admin-tab]').forEach(function (tab) {
      tab.addEventListener('click', function () {
        document.querySelectorAll('[data-admin-tab]').forEach(function (item) { item.classList.remove('is-active'); item.setAttribute('aria-selected', 'false'); });
        tab.classList.add('is-active'); tab.setAttribute('aria-selected', 'true');
        Object.keys(loaders).forEach(function (key) { document.getElementById('admin-panel-' + key).hidden = key !== tab.dataset.adminTab; });
        loaders[tab.dataset.adminTab]();
      });
    });

    await loadStats();
    await loadAdminListings();
  }

  /* ---------- boot ---------- */

  async function boot() {
    if (location.protocol === 'file:') {
      var main = document.getElementById('main');
      if (main) main.insertAdjacentHTML('afterbegin', '<div class="container" style="padding-top:24px"><div class="notice notice--error">This marketplace needs a local server. From the site folder, run <code>python server.py</code> and open <code>http://localhost:8000/market.html</code>.</div></div>');
    }
    try { currentUser = (await api('/api/auth/me')).user; }
    catch (error) { currentUser = null; }
    updateAuthLink();
    try { await loadCategories(); }
    catch (error) { /* categories are optional on some pages */ }

    var pages = { home: initHome, browse: initBrowse, listing: initListing, checkout: initCheckout, sell: initSell, dashboard: initDashboard, messages: initMessages, auth: initAuth, signup: initSignup, admin: initAdmin };
    if (pages[page]) { try { await pages[page](); } catch (error) { console.error(error); toast(error.message); } }
  }

  boot();
})();
