/* Meridian assistant — animated, self-contained chatbot widget */
(function () {
  'use strict';
  if (window.__meridianChatbot) return;
  window.__meridianChatbot = true;

  var QUICK = [
    { label: 'How do I sell?', ask: 'How do I sell something?' },
    { label: 'Browse items', ask: 'Browse listings' },
    { label: 'How trades work', ask: 'How do trades work?' },
    { label: 'Payment help', ask: 'How does payment work?' }
  ];

  var WELCOME =
    '<p>Hi there! <span aria-hidden="true">👋</span> I’m Merid. — your marketplace assistant.</p>' +
    '<p>I can help you find something, list an item, swap with someone, or answer questions about your account.</p>';

  var root, panel, messages, form, input, sendBtn, launcher, hint, typing;

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function link(href, label) {
    return '<a href="' + esc(href) + '">' + esc(label) + '</a>';
  }

  function money(value) {
    var number = Number(value) || 0;
    return '$' + number.toFixed(2).replace(/\.00$/, '');
  }

  function scrollToLatest() {
    messages.scrollTop = messages.scrollHeight;
  }

  function quickHtml(items) {
    if (!items || !items.length) return '';
    return '<div class="chat-quick">' + items.map(function (item) {
      return '<button type="button" data-chat-ask="' + esc(item.ask) + '">' + esc(item.label) + '</button>';
    }).join('') + '</div>';
  }

  function bindQuick(scope) {
    scope.querySelectorAll('[data-chat-ask]').forEach(function (chip) {
      chip.addEventListener('click', function () {
        send(chip.getAttribute('data-chat-ask'));
      });
    });
  }

  function addBot(html, quick) {
    var row = document.createElement('div');
    row.className = 'chat-msg chat-msg--bot';
    row.innerHTML = '<span class="chat-msg-avatar" aria-hidden="true">✦</span>' +
      '<div class="chat-bubble">' + html + quickHtml(quick) + '</div>';
    messages.appendChild(row);
    bindQuick(row);
    scrollToLatest();
    return row;
  }

  function addUser(text) {
    var row = document.createElement('div');
    row.className = 'chat-msg chat-msg--user';
    row.innerHTML = '<div class="chat-bubble">' + esc(text) + '</div>';
    messages.appendChild(row);
    scrollToLatest();
  }

  function showTyping() {
    typing.hidden = false;
    scrollToLatest();
  }

  function hideTyping() {
    typing.hidden = true;
  }

  function resultCard(item) {
    var image = (item.images || [])[0]
      ? '<img src="' + esc(item.images[0]) + '" alt="">'
      : '<span class="chat-result-fallback" aria-hidden="true">✦</span>';
    return '<a class="chat-result" href="listing.html?id=' + esc(item.id) + '">' + image +
      '<span><strong>' + esc(item.title) + '</strong><small>' + esc(money(item.price)) + ' · View item →</small></span></a>';
  }

  function extractQuery(text) {
    var match = text.toLowerCase().match(/(?:search for|look for|looking for|find|show me|do you have|got any)\s+(.+)/);
    var query = match ? match[1] : text;
    query = query.replace(/\b(listings?|items?|products?|on (the )?market(place)?|please|thanks?|available)\b/g, ' ')
      .replace(/[?.!,]+$/, '').trim();
    return query.split(/\s+/).slice(0, 4).join(' ').trim();
  }

  async function searchListings(text) {
    var query = extractQuery(text);
    if (query.length < 2) return null;
    try {
      var response = await fetch('/api/listings?search=' + encodeURIComponent(query) + '&limit=3');
      if (!response.ok) return null;
      var payload = await response.json();
      var items = payload.data && payload.data.items;
      if (!items || !items.length) {
        return '<p>No listings matched “' + esc(query) + '” right now.</p>' +
          '<p>Try ' + link('browse.html', 'browsing all listings') + ' or ' + link('sell.html', 'posting a wanted item') + '.</p>';
      }
      return '<p>Here are ' + items.length + ' listing' + (items.length > 1 ? 's' : '') + ' for “' + esc(query) + '”:</p>' +
        items.map(resultCard).join('') +
        '<p style="margin-top:10px">' + link('browse.html?search=' + encodeURIComponent(query), 'See all results →') + '</p>';
    } catch (error) {
      return null;
    }
  }

  async function respond(text) {
    var t = text.toLowerCase().trim();

    if (/^(hi|hello|hey|yo|good (morning|afternoon|evening))\b/.test(t) || t === 'k' || t === 'ok') {
      return { html: '<p>Hey! What can I help you with today?</p>', quick: QUICK };
    }
    if (/\b(sell|list an? item|post an? item|create an? listing|specification|specs)\b/.test(t)) {
      return {
        html: '<p>Listings take just a minute. Head to ' + link('sell.html', 'the Sell page') +
          ' to add a title, photo, price and description.</p>' +
          '<p>You can also add <strong>product specifications</strong> — one “Label: value” detail per line — and buyers can expand them on your listing.</p>',
        quick: [{ label: 'How should I price it?', ask: 'How do I price my item?' }]
      };
    }
    if (/\b(price|pricing|how much|worth)\b/.test(t)) {
      return {
        html: '<p>A good price starts with a quick search of similar items on ' + link('browse.html', 'Browse') +
          '. Factor in condition, age and whether the original packaging is included.</p>' +
          '<p>Listings can be sale-only, trade-only, or both — offering both often gets more interest.</p>'
      };
    }
    if (/\b(trade|swap|exchange)\b/.test(t)) {
      return {
        html: '<p>Found something you like? Open its listing and choose <strong>Propose a trade</strong>, then pick one of your own listings to offer.</p>' +
          '<p>The owner can accept or decline, and you can ' + link('messages.html', 'message them') + ' to agree on details first.</p>',
        quick: [{ label: 'Browse trade items', ask: 'Show me items open to trade' }]
      };
    }
    if (/\b(pay|payment|stripe|checkout|card|money)\b/.test(t)) {
      return {
        html: '<p>When you buy an item, payment goes through a secure checkout. This local demo runs in <strong>demo payment mode</strong> — no real money moves.</p>' +
          '<p>For real payments the site owner sets a Stripe key and webhook. Orders track from paid to shipped to complete in ' + link('dashboard.html', 'your dashboard') + '.</p>'
      };
    }
    if (/\b(login|log in|sign in|register|sign up|account|password|profile)\b/.test(t)) {
      return {
        html: '<p>You can ' + link('auth.html', 'sign in or create an account') + ' in a couple of clicks.</p>' +
          '<p>Try the demo account: <code>demo@example.com</code> / <code>demo1234</code>. Your profile, listings, orders and trades all live in ' + link('dashboard.html', 'the dashboard') + '.</p>',
        quick: [{ label: 'Admin demo', ask: 'Is there an admin account?' }]
      };
    }
    if (/\b(admin|moderat|report)\b/.test(t)) {
      return {
        html: '<p>Admins can review listings, resolve reports and see activity stats in ' + link('admin.html', 'the admin area') + '.</p>' +
          '<p>Demo admin login: <code>admin@example.com</code> / <code>admin1234</code>.</p>'
      };
    }
    if (/\b(message|chat|contact seller|reply|inbox)\b/.test(t)) {
      return {
        html: '<p>Every deal has its own conversation thread, tied to the listing. Open ' + link('messages.html', 'Messages') +
          ' to reply, or use “Message seller” on any listing to start a new thread.</p>'
      };
    }
    if (/\b(order|shipping|ship|deliver|track|complete)\b/.test(t)) {
      return {
        html: '<p>You can follow every purchase in ' + link('dashboard.html', 'Orders') + '. Sellers mark an order shipped, and buyers confirm when it arrives.</p>' +
          '<p>Arrange handover details with the seller in ' + link('messages.html', 'Messages') + '.</p>'
      };
    }
    if (/\b(safe|scam|trust|fraud|stolen)\b/.test(t)) {
      return {
        html: '<p>Meet in a public place for local swaps, inspect items before paying, and keep conversations on the platform.</p>' +
          '<p>If something looks wrong, use “Report this listing” — an admin will review it.</p>'
      };
    }
    if (/\b(studio|services|about|contact|meridian)\b/.test(t)) {
      return {
        html: '<p>Meridian is also a strategy and design studio. See ' + link('index.html', 'the studio site') + ', ' +
          link('services.html', 'our services') + ', ' + link('about.html', 'about us') + ' or ' + link('contact.html', 'contact details') + '.</p>' +
          '<p>For marketplace help, just ask me anything below.</p>'
      };
    }
    if (/\b(thank|thanks|bye|great|cool)\b/.test(t)) {
      return { html: '<p>Happy to help! Come back any time. <span aria-hidden="true">🌿</span></p>', quick: QUICK };
    }
    if (/\b(browse|buy|search|find|show|looking for|look for|any|do you have|got any)\b/.test(t) && extractQuery(t).length > 1) {
      var results = await searchListings(t);
      if (results) return { html: results };
      return {
        html: '<p>Let’s find it. Try ' + link('browse.html', 'Browse') + ' to filter by category, condition, type and price — or tell me what you’re looking for.</p>',
        quick: [{ label: 'Electronics', ask: 'Find electronics' }, { label: 'Furniture', ask: 'Find furniture' }, { label: 'Books', ask: 'Find books' }]
      };
    }

    return {
      html: '<p>I can help with buying, selling, trading, payments, account questions and the studio site.</p>' +
        '<p>Try one of these, or type your own question.</p>',
      quick: QUICK
    };
  }

  function setOpen(open) {
    root.classList.toggle('is-open', open);
    panel.hidden = !open;
    launcher.setAttribute('aria-expanded', String(open));
    if (open) {
      input.focus();
      scrollToLatest();
    } else {
      launcher.focus();
    }
  }

  async function send(text) {
    var value = String(text || '').trim();
    if (!value) return;
    if (panel.hidden) setOpen(true);
    addUser(value);
    input.value = '';
    sendBtn.disabled = true;
    showTyping();
    var delay = 480 + Math.random() * 380;
    window.setTimeout(async function () {
      try {
        var reply = await respond(value);
        hideTyping();
        addBot(reply.html, reply.quick);
      } catch (error) {
        hideTyping();
        addBot('<p>Sorry, something went wrong. Please try again.</p>');
      }
      sendBtn.disabled = false;
      input.focus();
    }, delay);
  }

  function init() {
    root = document.createElement('div');
    root.className = 'chatbot';
    root.innerHTML =
      '<div class="chatbot-hint" aria-hidden="true">Need a hand? Ask me ✦</div>' +
      '<div class="chatbot-panel" id="chatbot-panel" hidden role="region" aria-label="Chat with Merid.">' +
        '<div class="chatbot-header">' +
          '<span class="chatbot-avatar" aria-hidden="true">✦</span>' +
          '<span class="chatbot-header-copy"><strong>Merid.</strong><small>Here to help you buy, sell &amp; swap</small></span>' +
          '<button type="button" class="chatbot-close" aria-label="Close chat">×</button>' +
        '</div>' +
        '<div class="chatbot-messages" role="log" aria-live="polite" aria-relevant="additions"></div>' +
        '<div class="chat-typing" hidden aria-hidden="true"><i></i><i></i><i></i></div>' +
        '<form class="chatbot-composer">' +
          '<label class="sr-only" for="chatbot-input">Your message</label>' +
          '<input id="chatbot-input" type="text" autocomplete="off" maxlength="300" placeholder="Ask me anything…">' +
          '<button class="chatbot-send" type="submit" aria-label="Send message">→</button>' +
        '</form>' +
        '<div class="chatbot-foot">Merid. · Meridian Market demo assistant</div>' +
      '</div>' +
      '<button type="button" class="chatbot-launcher" aria-label="Open chat with Merid." aria-controls="chatbot-panel" aria-expanded="false">' +
        '<svg class="chat-icon--closed" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
          '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v9a2.5 2.5 0 0 1-2.5 2.5H10l-5 4v-4H6.5A2.5 2.5 0 0 1 4 14.5v-9Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>' +
          '<circle cx="8.5" cy="10" r="1" fill="currentColor"/><circle cx="12" cy="10" r="1" fill="currentColor"/><circle cx="15.5" cy="10" r="1" fill="currentColor"/>' +
        '</svg>' +
        '<svg class="chat-icon--open" viewBox="0 0 24 24" fill="none" aria-hidden="true">' +
          '<path d="m6 6 12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>' +
        '</svg>' +
      '</button>';
    document.body.appendChild(root);

    panel = root.querySelector('.chatbot-panel');
    messages = root.querySelector('.chatbot-messages');
    form = root.querySelector('.chatbot-composer');
    input = root.querySelector('#chatbot-input');
    sendBtn = root.querySelector('.chatbot-send');
    launcher = root.querySelector('.chatbot-launcher');
    hint = root.querySelector('.chatbot-hint');
    typing = root.querySelector('.chat-typing');

    launcher.addEventListener('click', function () { setOpen(panel.hidden); });
    root.querySelector('.chatbot-close').addEventListener('click', function () { setOpen(false); });
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      send(input.value);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !panel.hidden) setOpen(false);
    });

    addBot(WELCOME, QUICK);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
