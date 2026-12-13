// Progressive enhancement: the form posts to subscribe.php without JS;
// with JS we submit via fetch and show the result inline.
(() => {
  const form = document.getElementById('signup');
  const email = document.getElementById('email');
  const status = document.getElementById('status');
  const button = form.querySelector('button');

  const say = (text, kind = '') => {
    status.textContent = text;
    status.className = 'status' + (kind ? ' ' + kind : '');
  };

  // Non-JS fallback redirects back here with ?subscribed=1 or ?error=...
  const params = new URLSearchParams(location.search);
  if (params.has('subscribed')) {
    form.classList.add('done');
    say("Thanks! We'll be in touch.", 'ok');
    history.replaceState(null, '', location.pathname);
  } else if (params.has('error')) {
    say(params.get('error') || 'Something went wrong. Please try again.', 'error');
    history.replaceState(null, '', location.pathname);
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!email.value.trim() || !email.checkValidity()) {
      say('Please enter a valid email address.', 'error');
      email.focus();
      return;
    }

    button.disabled = true;
    say('Sending…');
    try {
      const res = await fetch(form.action, {
        method: 'POST',
        body: new FormData(form),
        headers: { Accept: 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        form.classList.add('done');
        say(data.message || "Thanks! We'll be in touch.", 'ok');
      } else {
        say(data.message || 'Something went wrong. Please try again.', 'error');
      }
    } catch {
      say('Network error. Please try again.', 'error');
    } finally {
      button.disabled = false;
    }
  });
})();
