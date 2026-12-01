/* Meridian — shared interactions */
(function () {
  'use strict';

  document.documentElement.classList.add('js');

  // Mobile navigation
  var toggle = document.querySelector('.nav-toggle');
  var nav = document.getElementById('primary-nav');

  function closeNav() {
    if (!nav || !toggle) return;
    nav.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
  }

  if (toggle && nav) {
    toggle.addEventListener('click', function () {
      var open = !nav.classList.contains('is-open');
      nav.classList.toggle('is-open', open);
      toggle.setAttribute('aria-expanded', String(open));
    });

    nav.addEventListener('click', function (event) {
      if (event.target.closest('a')) closeNav();
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') closeNav();
    });
  }

  // Footer year
  var year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());

  // Scroll reveal
  var revealItems = document.querySelectorAll('[data-reveal]');
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (!reduceMotion && 'IntersectionObserver' in window) {
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });

    revealItems.forEach(function (item) { observer.observe(item); });
  } else {
    revealItems.forEach(function (item) { item.classList.add('is-visible'); });
  }

  // Contact form — client-side validation, then AJAX delivery via Formspree
  var form = document.getElementById('contact-form');
  if (!form) return;

  var status = document.getElementById('form-status');
  var submitButton = form.querySelector('button[type="submit"]');

  function setStatus(message, isError) {
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('is-error', Boolean(isError));
  }

  function showFormspreeErrors(data) {
    var handled = false;
    if (data && Array.isArray(data.errors)) {
      data.errors.forEach(function (error) {
        var field = error.field ? form.elements[error.field] : null;
        if (field && field.setAttribute) {
          setError(field, error.message || 'Please check this field.');
          handled = true;
        }
      });
    }
    if (handled) {
      setStatus('Please check the highlighted field and try again.', true);
    } else {
      setStatus((data && data.error) || 'Your message could not be sent. Please try again or email us directly.', true);
    }
  }

  function setError(field, message) {
    var error = document.getElementById(field.id + '-error');
    if (message) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
    if (error) error.textContent = message;
    return !message;
  }

  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    setStatus('');

    var name = document.getElementById('name');
    var email = document.getElementById('email');
    var message = document.getElementById('message');
    var valid = true;

    valid = setError(name, name.value.trim() ? '' : 'Please enter your name.') && valid;
    valid = setError(email, /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim()) ? '' : 'Please enter a valid email address.') && valid;
    valid = setError(message, message.value.trim() ? '' : 'Please tell us a little about your project.') && valid;

    if (!valid) {
      setStatus('Please check the highlighted fields.', true);
      var firstInvalid = form.querySelector('[aria-invalid="true"]');
      if (firstInvalid) firstInvalid.focus();
      return;
    }

    if (submitButton) submitButton.disabled = true;
    setStatus('Sending your message…');

    try {
      var response = await fetch(form.action, {
        method: 'POST',
        body: new FormData(form),
        headers: { 'Accept': 'application/json' }
      });
      var data = {};
      try { data = await response.json(); } catch (error) { data = {}; }
      if (response.ok && data.ok !== false) {
        setStatus('Thanks! Your message has been sent — we’ll be in touch shortly.');
        form.reset();
        ['name', 'email', 'message'].forEach(function (id) {
          var field = document.getElementById(id);
          if (field) setError(field, '');
        });
      } else {
        showFormspreeErrors(data);
      }
    } catch (error) {
      setStatus('We couldn’t reach the form service. Please check your connection or email us directly.', true);
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  });
})();
