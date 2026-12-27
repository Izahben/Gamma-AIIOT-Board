/* Gamma account and board pairing for the browser preview. */
(async function initCloudAccount() {
  const signInForm = document.getElementById('sign-in-form');
  const signInTitle = document.getElementById('sign-in-title');
  const signInButton = document.getElementById('sign-in-button');
  const signInStatus = document.getElementById('sign-in-status');
  const authModeButton = document.getElementById('auth-mode-button');
  const emailInput = document.getElementById('account-email-input');
  const passwordInput = document.getElementById('account-password-input');
  const confirmPasswordField = document.getElementById('confirm-password-field');
  const confirmPasswordInput = document.getElementById('account-password-confirm-input');
  const accountEmail = document.getElementById('account-email');
  const boardsList = document.getElementById('boards-list');
  const boardsStatus = document.getElementById('boards-status');
  const addButton = document.getElementById('add-board-btn');
  const signOutButton = document.getElementById('sign-out-btn');
  const pairForm = document.getElementById('pair-form');
  const pairCode = document.getElementById('pair-code');
  const pairButton = document.getElementById('pair-submit');
  let gamma;
  let userId = null;
  let accountRevision = 0;
  let creatingAccount = false;

  const authErrors = {
    invalid_credentials: 'Check your email and Gamma password.',
    email_not_confirmed: 'Open your confirmation email and verify your address before signing in.',
    weak_password: 'Choose a stronger password that meets Gamma’s password requirements.',
    signup_disabled: 'Gamma account creation is currently disabled.',
    email_provider_disabled: 'Email and password sign-in is currently disabled.',
    email_address_not_authorized: 'Gamma’s email service cannot send to this address yet.',
    over_email_send_rate_limit: 'Too many confirmation emails were requested. Wait and try again.',
    user_already_exists: 'If you already have a Gamma account, sign in with your password.',
  };

  try {
    // Supabase verifies the email before redirecting here. Keep password sign-in manual.
    const returnUrl = new URL(location.href);
    if (returnUrl.searchParams.has('code')) {
      returnUrl.searchParams.delete('code');
      history.replaceState(history.state, '', returnUrl);
    }

    const response = await fetch('/gamma-config.json', { cache: 'no-store' });
    if (!response.ok) throw new Error('Check that web/gamma-config.json is in the project.');
    const config = await response.json();
    const publishableKey = config.publishableKey?.trim();
    if (!publishableKey?.startsWith('sb_publishable_')) {
      throw new Error('Paste your Supabase publishable key into web/gamma-config.json.');
    }
    await loadSupabase();
    gamma = window.supabase.createClient(config.projectUrl, publishableKey, {
      auth: {
        storage: window.sessionStorage,
        flowType: 'pkce',
        detectSessionInUrl: false,
      },
    });
  } catch (error) {
    signInStatus.textContent = error.message;
    return;
  }

  function clearPasswords() {
    passwordInput.value = '';
    confirmPasswordInput.value = '';
  }

  function setAccountMode(createAccount) {
    creatingAccount = createAccount;
    signInTitle.textContent = createAccount ? 'Create your Gamma account' : 'Sign in to Gamma';
    signInButton.textContent = createAccount ? 'Create account' : 'Sign in';
    authModeButton.textContent = createAccount ? 'Sign in as an existing user' : 'Create account';
    confirmPasswordField.classList.toggle('hidden', !createAccount);
    confirmPasswordInput.disabled = !createAccount;
    confirmPasswordInput.required = createAccount;
    signInStatus.textContent = '';
    clearPasswords();
  }

  function showPairForm(show) {
    pairForm.classList.toggle('hidden', !show);
    addButton.setAttribute('aria-expanded', String(show));
    if (show) {
      boardsStatus.textContent = '';
      pairCode.focus();
    } else {
      pairForm.reset();
    }
  }

  function renderBoards(boards) {
    boardsList.replaceChildren();
    for (const board of boards) {
      const card = document.createElement('li');
      card.className = 'card board-card';

      const name = document.createElement('strong');
      name.textContent = board.name;
      const id = document.createElement('code');
      id.textContent = 'Board ID · ' + board.id;
      const details = document.createElement('p');
      details.className = 'account-message';
      details.textContent = board.is_demo ? 'Simulated ESP32-S3' : 'Paired · Awaiting cloud connection';
      card.append(name, details, id);

      if (board.is_demo) {
        const open = document.createElement('button');
        open.className = 'btn btn-ghost';
        open.type = 'button';
        open.textContent = 'Open dashboard';
        open.addEventListener('click', () => {
          openPreviewBoard(board.id);
          location.hash = '';
          showView();
        });
        card.append(open);
      }
      boardsList.append(card);
    }
  }

  async function listBoards(message = '') {
    const revision = accountRevision;
    boardsStatus.textContent = 'Loading boards…';
    try {
      const { data, error } = await gamma.from('gamma_boards')
        .select('id, name, is_demo')
        .order('paired_at', { ascending: false });
      if (revision !== accountRevision) return;
      if (error) throw error;
      renderBoards(data);
      boardsStatus.textContent = message || (data.length ? '' : 'Choose Add board to link your first board.');
    } catch (error) {
      if (revision !== accountRevision) return;
      boardsStatus.textContent = ['PGRST205', '42P01'].includes(error.code)
        ? 'Run supabase/pairing.sql in your gamma-dev SQL Editor, then reload.'
        : 'Could not load boards. Reload to try again.';
    }
  }

  gamma.auth.onAuthStateChange((event, session) => {
    const nextId = session?.user.id ?? null;
    previewAccessToken = session?.access_token ?? null;
    if (event !== 'INITIAL_SESSION' && nextId === userId) return;
    userId = nextId;
    accountRevision++;
    openPreviewBoard(null);
    boardsList.replaceChildren();
    showPairForm(false);
    accountEmail.textContent = session?.user.email ?? '';
    document.documentElement.classList.toggle('account-required', !session);

    setAccountMode(false);
    signInButton.disabled = false;
    authModeButton.disabled = false;
    if (session) {
      location.hash = 'boards';
      showView();
      setTimeout(() => { if (userId === nextId) listBoards(); }, 0);
    } else if (event === 'SIGNED_OUT') {
      emailInput.focus();
    }
  });

  for (const input of [passwordInput, confirmPasswordInput]) {
    input.addEventListener('copy', event => event.preventDefault());
    input.addEventListener('cut', event => event.preventDefault());
  }

  authModeButton.addEventListener('click', () => {
    setAccountMode(!creatingAccount);
    emailInput.focus();
  });

  signInForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (signInButton.disabled) return;

    const email = emailInput.value.trim();
    const password = passwordInput.value;
    const isSignUp = creatingAccount;
    if (isSignUp && password !== confirmPasswordInput.value) {
      signInStatus.textContent = 'Your passwords must match.';
      confirmPasswordInput.value = '';
      confirmPasswordInput.focus();
      return;
    }

    const failureMessage = isSignUp
      ? 'Could not create your account. Check your connection and try again.'
      : 'Could not sign in. Check your connection and try again.';
    signInButton.disabled = true;
    authModeButton.disabled = true;
    signInStatus.textContent = isSignUp ? 'Creating your account…' : 'Signing in…';
    try {
      const { data, error } = isSignUp
        ? await gamma.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: location.origin + '/' },
        })
        : await gamma.auth.signInWithPassword({ email, password });

      if (error) {
        signInStatus.textContent = authErrors[error.code] || failureMessage;
      } else if (isSignUp && !data.session) {
        setAccountMode(false);
        signInStatus.textContent = 'Check your email to confirm your account, then sign in.';
      } else if (!data.session) {
        signInStatus.textContent = failureMessage;
      }
    } catch {
      signInStatus.textContent = failureMessage;
    } finally {
      clearPasswords();
      signInButton.disabled = false;
      authModeButton.disabled = false;
    }
  });

  signOutButton.addEventListener('click', async () => {
    const status = document.getElementById('settings-status');
    status.textContent = '';
    signOutButton.disabled = true;
    try {
      const { error } = await gamma.auth.signOut({ scope: 'local' });
      if (error && userId) status.textContent = 'Could not sign out. Try again.';
    } catch {
      if (userId) status.textContent = 'Could not sign out. Try again.';
    } finally {
      signOutButton.disabled = false;
    }
  });

  addButton.addEventListener('click', () => showPairForm(true));
  document.getElementById('pair-cancel').addEventListener('click', () => {
    showPairForm(false);
    addButton.focus();
  });

  pairForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!userId) return;
    const code = pairCode.value.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(code)) {
      boardsStatus.textContent = 'Enter the full 16-character pairing code.';
      pairCode.focus();
      return;
    }

    const revision = accountRevision;
    pairButton.disabled = true;
    boardsStatus.textContent = 'Linking board…';
    try {
      const { error } = await gamma.rpc('claim_gamma_board', { p_code: code });
      if (revision !== accountRevision) return;
      if (error) throw error;
      showPairForm(false);
      await listBoards('Board linked to your account.');
    } catch (error) {
      if (revision !== accountRevision) return;
      if (error.code === '42501') {
        boardsStatus.textContent = 'Sign in again with your Gamma password to link a board.';
      } else if (error.code === 'P0001') {
        boardsStatus.textContent = 'This pairing code is invalid, expired or already used.';
      } else {
        boardsStatus.textContent = 'Could not link this board. Check your connection and pairing setup.';
      }
    } finally {
      pairButton.disabled = false;
    }
  });
})();

function loadSupabase() {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.119.2';
    script.integrity = 'sha384-7i/4BYWz4Mn+lJfg2HWfEPfZQ7tmFKF3CTSKlXBpxWjNlLjcg+T6smpHG4gLmU1u';
    script.crossOrigin = 'anonymous';
    script.onload = resolve;
    script.onerror = () => reject(new Error('Could not load sign-in. Check your internet connection and reload.'));
    document.head.append(script);
  });
}