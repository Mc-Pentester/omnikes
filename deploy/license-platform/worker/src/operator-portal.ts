function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  };
  return value.replace(/[&<>"']/g, (character) => entities[character] ?? character);
}

export function renderOperatorPortal(_actorEmail: string, nonce: string): string {
  return `<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>OmniKès — Portail opérateur</title>
  <style>
    :root{color-scheme:dark;--bg:#0b1220;--panel:#121d30;--panel2:#17243a;--line:#2b3b55;--text:#edf3fb;--muted:#9eb0c8;--accent:#6fb6ff;--danger:#ff7777;--ok:#73d6a3}
    *{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
    header{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:16px 24px;border-bottom:1px solid var(--line);background:#0e192a;position:sticky;top:0;z-index:5}
    .brand{font-size:18px;font-weight:750;letter-spacing:.02em}.subbrand,.muted{color:var(--muted)}.actor{font-size:12px;color:var(--muted);text-align:right}
    main{max-width:1500px;margin:0 auto;padding:24px}.intro{display:flex;justify-content:space-between;align-items:end;gap:16px;margin-bottom:20px}
    h1{font-size:26px;margin:0 0 4px}h2{font-size:20px;margin:0 0 4px}h3{font-size:15px;margin:0 0 12px}
    p{margin:0;color:var(--muted)}button,input,select{font:inherit}button{cursor:pointer;border:1px solid #3b5b7e;background:#1d3a5b;color:#fff;border-radius:8px;padding:8px 12px}
    button:hover{background:#28517b}button:disabled{opacity:.45;cursor:not-allowed}.secondary{background:#202d40;border-color:var(--line)}.danger{background:#4a242d;border-color:#82414b}.small{padding:5px 8px;font-size:12px}
    .stats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:10px;margin-bottom:20px}.stat,.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px}
    .stat{padding:14px}.stat strong{display:block;font-size:24px}.stat span{color:var(--muted);font-size:12px}
    .layout{display:grid;grid-template-columns:310px minmax(0,1fr);gap:16px;align-items:start}.panel{padding:16px;margin-bottom:16px}
    .section-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px}.org-list{display:grid;gap:7px;margin-top:12px}
    .org-item{display:block;text-align:left;width:100%;background:var(--panel2);border-color:transparent}.org-item.active{border-color:var(--accent);background:#1b3552}
    .org-item small{display:block;color:var(--muted);font-size:11px}.form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
    label{display:grid;gap:5px;color:var(--muted);font-size:12px}input,select{width:100%;background:#0d1727;color:var(--text);border:1px solid var(--line);border-radius:7px;padding:8px}
    input[type=checkbox]{width:auto}.check{display:flex;align-items:center;gap:8px}.form-actions{display:flex;justify-content:flex-end;margin-top:12px}
    .details-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.table-wrap{overflow-x:auto}
    table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600;white-space:nowrap}
    .pill{display:inline-block;padding:2px 7px;border-radius:99px;background:#26384f;color:#dce9f7;font-size:11px}.pill.ok{background:#173d32;color:#a9f0ce}.pill.bad{background:#4a252d;color:#ffb7b7}
    .actions{display:flex;gap:5px;flex-wrap:wrap}.empty{padding:22px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:9px}
    #error{display:none;padding:10px 12px;margin-bottom:16px;background:#46252c;border:1px solid #854650;border-radius:8px;color:#ffd5d5}
    #activation-result{white-space:pre-wrap;overflow-wrap:anywhere;background:#0b1727;padding:12px;border-radius:8px;border:1px solid var(--line);margin-top:10px}
    .hidden{display:none!important}.foot{color:var(--muted);font-size:11px;margin-top:18px}
    @media(max-width:1050px){.stats{grid-template-columns:repeat(3,1fr)}.layout{grid-template-columns:260px minmax(0,1fr)}}
    @media(max-width:760px){header{padding:12px 14px;align-items:flex-start;flex-direction:column}.actor{text-align:left}main{padding:14px}.intro{align-items:flex-start;flex-direction:column}.stats{grid-template-columns:repeat(2,1fr)}.layout,.details-grid{grid-template-columns:1fr}.form-grid{grid-template-columns:1fr}}
  </style>
</head>
<body>
<header>
  <div><div class="brand">OmniKès</div><div class="subbrand">Plateforme centrale de licences</div></div>
  <div class="actor">Session sécurisée par Supabase Auth + MFA TOTP<br><strong id="operator-email">Non connecté</strong> <button id="logout" class="secondary small hidden" type="button">Déconnexion</button></div>
</header>
<main>
  <section id="login-panel" class="panel">
    <h2>Connexion opérateur</h2>
    <p>Accès réservé à l'adresse autorisée. Une vérification par application d'authentification (TOTP) est obligatoire.</p>
    <form id="login-form" style="max-width:420px;margin-top:14px">
      <label>Adresse e-mail<input id="login-email" type="email" autocomplete="username" required ></label>
      <label style="margin-top:10px">Mot de passe<input id="login-password" type="password" autocomplete="current-password" required></label>
      <div class="form-actions"><button type="submit">Se connecter</button></div>
    </form>
    <div id="mfa-panel" class="hidden" style="max-width:520px;margin-top:18px">
      <h3>Vérification en deux étapes</h3>
      <p id="mfa-instructions">Ouvre ton application d'authentification et saisis le code temporaire.</p>
      <img id="mfa-qr" class="hidden" alt="QR code d'enrôlement TOTP" style="width:220px;max-width:100%;background:white;padding:8px;border-radius:8px">
      <p id="mfa-secret" class="hidden" style="overflow-wrap:anywhere;margin:8px 0"></p>
      <form id="mfa-form">
        <label>Code de vérification<input id="mfa-code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6,8}" minlength="6" maxlength="8" required></label>
        <div class="form-actions"><button type="submit">Vérifier et ouvrir le portail</button></div>
      </form>
      <button id="begin-mfa-setup" class="secondary hidden" type="button">Configurer mon application d'authentification</button>
    </div>
    <div id="auth-error" role="alert" style="display:none;margin-top:12px;color:#ffb7b7"></div>
  </section>
  <div id="operator-workspace" class="hidden">
  <section class="intro">
    <div><h1>Portail opérateur</h1><p>Organisations, abonnements, installations et journal d’audit.</p></div>
    <button id="refresh" class="secondary" type="button">Actualiser les données</button>
  </section>
  <div id="error" role="alert"></div>
  <section id="stats" class="stats" aria-label="Indicateurs"></section>
  <div class="layout">
    <aside>
      <section class="panel">
        <div class="section-head"><h3>Organisations</h3><span id="org-count" class="pill">0</span></div>
        <form id="create-org">
          <div class="form-grid">
            <label>Clé organisation<input id="org-key" required minlength="2" maxlength="80" pattern="[A-Za-z0-9][A-Za-z0-9_-]*" placeholder="ex. magasin-centre"></label>
            <label>Nom affiché<input id="org-name" required minlength="2" maxlength="160" placeholder="Nom de l’entreprise"></label>
          </div>
          <div class="form-actions"><button type="submit">Créer l’organisation</button></div>
        </form>
        <div id="organizations" class="org-list"><div class="empty">Chargement…</div></div>
      </section>
    </aside>
    <section>
      <div id="empty-org" class="panel empty">Sélectionnez une organisation pour gérer son abonnement et ses installations.</div>
      <div id="org-panel" class="hidden">
        <section class="panel">
          <div class="section-head"><div><h2 id="selected-name"></h2><p id="selected-key"></p></div><span id="selected-installs" class="pill"></span></div>
          <div class="details-grid">
            <form id="create-sub">
              <h3>Créer un abonnement</h3>
              <div class="form-grid">
                <label>Statut
                  <select id="sub-status">
                    <option value="ACTIVE">Actif</option><option value="TRIAL">Essai 7 jours</option>
                    <option value="LEGACY">Legacy perpétuel</option><option value="FREE">Gratuit</option>
                  </select>
                </label>
                <label>Forfait
                  <select id="sub-plan">
                    <option value="OMNIKES_149">Essentiel — 149</option>
                    <option value="OMNIKES_249">Professionnel — 249</option>
                    <option value="OMNIKES_299">Entreprise — 299</option>
                    <option value="FREE">Gratuit</option>
                  </select>
                </label>
                <label>Périodicité
                  <select id="sub-interval"><option value="">Aucune</option><option value="MONTHLY">Mensuelle</option><option value="ANNUAL">Annuelle</option></select>
                </label>
                <label>Nombre maximal d’installations<input id="sub-max" type="number" min="1" max="10000" value="1" required></label>
                <label>Date de début<input id="sub-start" type="datetime-local" required></label>
                <label>Date d’expiration<input id="sub-expiry" type="datetime-local"></label>
              </div>
              <label class="check" style="margin-top:10px"><input id="sub-override" type="checkbox"> Dérogation opérateur</label>
              <div class="form-actions"><button type="submit">Créer l’abonnement</button></div>
              <p class="foot">L’essai est automatiquement fixé à 7 jours. Legacy est sans expiration.</p>
            </form>
            <form id="create-code">
              <h3>Émettre un code d’activation</h3>
              <label>Expiration du code<input id="code-expiry" type="datetime-local" required></label>
              <div class="form-actions"><button type="submit">Générer le code</button></div>
              <div id="activation-code-result" class="hidden">
                <div class="muted">Code affiché une seule fois — copiez-le et transmettez-le au client.</div>
                <pre id="activation-code"></pre>
                <button id="copy-code" class="secondary small" type="button">Copier le code</button>
              </div>

            </form>
            <form id="create-payment">
              <h3>Créer un lien de paiement</h3>
              <p class="foot">Le client paie par portefeuille mobile en Haïti ou par carte à l’international. L’abonnement est activé après confirmation du prestataire.</p>
              <div class="form-grid">
                <label>Forfait
                  <select id="payment-plan">
                    <option value="OMNIKES_149">Essentiel</option>
                    <option value="OMNIKES_249">Professionnel</option>
                    <option value="OMNIKES_299">Entreprise</option>
                  </select>
                </label>
                <label>Facturation
                  <select id="payment-interval">
                    <option value="ANNUAL">Annuelle — 149 / 249 / 299 USD</option>
                    <option value="MONTHLY">Mensuelle — 14,99 / 24,99 / 29,99 USD</option>
                  </select>
                </label>
                <label>Moyen de paiement
                  <select id="payment-method">
                    <option value="moncash">MonCash — Haïti</option>
                    <option value="natcash">NatCash — Haïti</option>
                    <option value="card">Visa / Mastercard — international</option>
                  </select>
                </label>
                <label>Nom du payeur<input id="payment-customer-name" required minlength="2" maxlength="160"></label>
                <label>E-mail du payeur (facultatif)<input id="payment-customer-email" type="email" maxlength="254"></label>
              </div>
              <div class="form-actions"><button type="submit">Générer le lien de paiement</button></div>
              <div id="payment-link-result" class="hidden" style="margin-top:12px">
                <p id="payment-link-summary"></p>
                <a id="payment-link" target="_blank" rel="noopener noreferrer"></a>
                <div class="form-actions"><button id="copy-payment-link" class="secondary small" type="button">Copier le lien</button></div>
              </div>
            </form>
          </div>
        </section>
        <section class="panel"><h3>Abonnements</h3><div id="subscriptions" class="table-wrap"><div class="empty">Aucun abonnement chargé.</div></div></section>
        <section class="panel"><h3>Installations</h3><div id="installations" class="table-wrap"><div class="empty">Aucune installation chargée.</div></div></section>
      </div>
    </section>
  </div>
  <section class="panel" style="margin-top:16px"><div class="section-head"><h3>Événements récents</h3><span class="muted">250 derniers événements</span></div><div id="events" class="table-wrap"><div class="empty">Chargement…</div></div></section>
  <div class="foot">Les actions sont journalisées côté plateforme. Ne partagez jamais les codes d’activation dans un canal public.</div>
  </div>
</main>
<script nonce="${nonce}">
(() => {
  const state = { organizations: [], selected: null, installations: [], events: [], dashboard: {} };
  const $ = (id) => document.getElementById(id);
  const showError = (message) => {
    const box = $('error');
    box.textContent = String(message || 'Une erreur est survenue.');
    box.style.display = 'block';
  };
  const clearError = () => { $('error').textContent = ''; $('error').style.display = 'none'; };
  let session = null;
  let activeFactorId = '';
  let activeChallengeId = '';
  let enrollmentMode = false;
  const authError = (message) => {
    $('auth-error').textContent = String(message || 'Authentification impossible.');
    $('auth-error').style.display = 'block';
  };
  const clearAuthError = () => { $('auth-error').textContent = ''; $('auth-error').style.display = 'none'; };
  const api = async (url, options, allowRetry = true) => {
    const opts = options || {};
    const headers = new Headers(opts.headers || {});
    headers.set('Accept', 'application/json');
    if (opts.body) headers.set('Content-Type', 'application/json');
    if (session && session.accessToken) headers.set('Authorization', 'Bearer ' + session.accessToken);
    const response = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && allowRetry && session && session.refreshToken && url !== '/operator/auth/refresh') {
      const refreshed = await fetch('/operator/auth/refresh', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ refreshToken: session.refreshToken })
      });
      const refreshedData = await refreshed.json().catch(() => ({}));
      if (refreshed.ok && refreshedData.session) {
        session = refreshedData.session;
        return api(url, options, false);
      }
      logout();
    }
    if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    return data;
  };
  const showWorkspace = async (email) => {
    $('login-panel').classList.add('hidden');
    $('operator-workspace').classList.remove('hidden');
    $('operator-email').textContent = email;
    $('logout').classList.remove('hidden');
    await refreshAll();
  };
  const requestMfaChallenge = async () => {
    const result = await api('/operator/auth/mfa/challenge', {
      method: 'POST', body: JSON.stringify({ accessToken: session.accessToken, factorId: activeFactorId })
    });
    activeChallengeId = result.challengeId;
    $('mfa-panel').classList.remove('hidden');
    $('mfa-instructions').textContent = enrollmentMode
      ? 'Scanne le QR code dans ton application, puis saisis le code à six chiffres.'
      : 'Saisis le code temporaire affiché par ton application d’authentification.';
    $('mfa-code').focus();
  };
  const beginEnrollment = async () => {
    const result = await api('/operator/auth/mfa/enroll', {
      method: 'POST', body: JSON.stringify({ accessToken: session.accessToken })
    });
    activeFactorId = result.factorId;
    enrollmentMode = true;
    $('mfa-qr').src = result.qrCode;
    $('mfa-qr').classList.remove('hidden');
    $('mfa-secret').textContent = 'Clé de secours à conserver en lieu sûr : ' + result.secret;
    $('mfa-secret').classList.remove('hidden');
    $('begin-mfa-setup').classList.add('hidden');
    await requestMfaChallenge();
  };
  const logout = () => {
    session = null; activeFactorId = ''; activeChallengeId = '';
    $('operator-workspace').classList.add('hidden');
    $('login-panel').classList.remove('hidden');
    $('operator-email').textContent = 'Non connecté';
    $('logout').classList.add('hidden');
    $('mfa-panel').classList.add('hidden');
    $('mfa-qr').classList.add('hidden');
    $('mfa-secret').classList.add('hidden');
    $('login-password').value = '';
  };
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); clearAuthError();
    try {
      const response = await fetch('/operator/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ email: $('login-email').value.trim(), password: $('login-password').value })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.session) throw new Error(result.error || 'OPERATOR_LOGIN_FAILED');
      session = result.session;
      if (result.aal === 'aal2') { await showWorkspace(result.email); return; }
      const verifiedFactors = Array.isArray(result.factors) ? result.factors : [];
      if (verifiedFactors.length) {
        activeFactorId = verifiedFactors[0].id;
        enrollmentMode = false;
        await requestMfaChallenge();
      } else {
        $('mfa-panel').classList.remove('hidden');
        $('mfa-instructions').textContent = 'Une application TOTP doit être configurée avant le premier accès.';
        $('begin-mfa-setup').classList.remove('hidden');
      }
    } catch (error) { authError(error.message); }
  });
  $('begin-mfa-setup').addEventListener('click', () => beginEnrollment().catch((error) => authError(error.message)));
  $('mfa-form').addEventListener('submit', async (event) => {
    event.preventDefault(); clearAuthError();
    try {
      const result = await api('/operator/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({
          accessToken: session.accessToken, factorId: activeFactorId,
          challengeId: activeChallengeId, code: $('mfa-code').value.trim()
        })
      });
      session = result.session;
      await showWorkspace(result.email);
    } catch (error) { authError(error.message); }
  });
  $('logout').addEventListener('click', logout);
  const formatDate = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  };
  const planName = (code) => ({
    OMNIKES_149: 'Essentiel ($149/an · $14.99/mois)', OMNIKES_249: 'Professionnel ($249/an · $24.99/mois)',
    OMNIKES_299: 'Entreprise ($299/an · $29.99/mois)', FREE: 'Gratuit'
  })[code] || String(code || '—');
  const statusName = (status) => ({
    ACTIVE: 'Actif', TRIAL: 'Essai', LEGACY: 'Legacy', FREE: 'Gratuit',
    SUSPENDED: 'Suspendu', EXPIRED: 'Expiré', CANCELLED: 'Annulé', REVOKED: 'Révoqué'
  })[status] || String(status || '—');
  const makeCell = (row, value) => {
    const cell = document.createElement('td');
    cell.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
    row.appendChild(cell);
    return cell;
  };
  const makeTable = (headers, rows) => {
    const pageSize = 10;
    let page = 0;
    const wrapper = document.createElement('div');
    const table = document.createElement('table');
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    headers.forEach((header) => { const th = document.createElement('th'); th.textContent = header; headRow.appendChild(th); });
    head.appendChild(headRow); table.appendChild(head);
    const body = document.createElement('tbody');
    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:10px;color:var(--muted);font-size:12px';
    const previous = document.createElement('button'); previous.type = 'button'; previous.className = 'small secondary'; previous.textContent = 'Précédent';
    const next = document.createElement('button'); next.type = 'button'; next.className = 'small secondary'; next.textContent = 'Suivant';
    const summary = document.createElement('span');
    const renderPage = () => {
      const pages = Math.max(1, Math.ceil(rows.length / pageSize));
      page = Math.min(page, pages - 1);
      body.replaceChildren(...rows.slice(page * pageSize, (page + 1) * pageSize));
      summary.textContent = rows.length + ' élément(s) · page ' + (page + 1) + ' / ' + pages;
      previous.disabled = page === 0; next.disabled = page >= pages - 1;
      controls.classList.toggle('hidden', rows.length <= pageSize);
    };
    previous.addEventListener('click', () => { page -= 1; renderPage(); });
    next.addEventListener('click', () => { page += 1; renderPage(); });
    table.appendChild(body);
    controls.append(previous, summary, next);
    wrapper.append(table, controls);
    renderPage();
    return wrapper;
  };
  const actionButton = (label, action, danger) => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = danger ? 'small danger' : 'small secondary';
    button.textContent = label;
    button.addEventListener('click', () => Promise.resolve(action()).catch((error) => showError(error.message)));
    return button;
  };
  const renderStats = () => {
    const items = [
      ['Organisations', state.dashboard.organizations],
      ['Abonnements actifs', state.dashboard.activeSubscriptions],
      ['Expirent sous 30 jours', state.dashboard.expiringSubscriptions],
      ['Installations actives', state.dashboard.activeInstallations],
      ['Installations révoquées', state.dashboard.revokedInstallations],
      ['Événements / 24 h', state.dashboard.recentEvents]
    ];
    $('stats').replaceChildren();
    items.forEach(([label, value]) => {
      const card = document.createElement('div'); card.className = 'stat';
      const strong = document.createElement('strong'); strong.textContent = String(value ?? 0);
      const span = document.createElement('span'); span.textContent = label;
      card.append(strong, span); $('stats').appendChild(card);
    });
    $('org-count').textContent = String(state.organizations.length);
  };
  const renderOrganizations = () => {
    const list = $('organizations'); list.replaceChildren();
    if (!state.organizations.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'Aucune organisation.'; list.appendChild(empty); return; }
    state.organizations.forEach((organization) => {
      const button = document.createElement('button'); button.type = 'button';
      button.className = 'org-item' + (state.selected && state.selected.id === organization.id ? ' active' : '');
      button.textContent = organization.displayName || organization.organizationKey;
      const small = document.createElement('small');
      small.textContent = organization.organizationKey + ' · ' + (organization.activeInstallations || 0) + ' installation(s)';
      button.appendChild(small);
      button.addEventListener('click', () => selectOrganization(organization.id).catch((error) => showError(error.message)));
      list.appendChild(button);
    });
  };
  const renderSubscriptions = () => {
    const host = $('subscriptions'); host.replaceChildren();
    const subscriptions = state.selected && Array.isArray(state.selected.subscriptions) ? state.selected.subscriptions : [];
    if (!subscriptions.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'Aucun abonnement.'; host.appendChild(empty); return; }
    const rows = subscriptions.map((subscription) => {
      const row = document.createElement('tr');
      makeCell(row, planName(subscription.planCode));
      const statusCell = makeCell(row, statusName(subscription.status));
      const badge = document.createElement('span'); badge.className = 'pill ' + (['ACTIVE','TRIAL','LEGACY','FREE'].includes(subscription.status) ? 'ok' : 'bad');
      badge.textContent = statusName(subscription.status); statusCell.replaceChildren(badge);
      makeCell(row, subscription.billingInterval || '—');
      makeCell(row, formatDate(subscription.startsAt));
      makeCell(row, formatDate(subscription.expiresAt));
      makeCell(row, subscription.maxInstallations);
      const actions = document.createElement('td'); actions.className = 'actions';
      if (!['SUSPENDED','EXPIRED','CANCELLED'].includes(subscription.status)) {
        actions.appendChild(actionButton('Suspendre', () => changeSubscription(subscription.id, 'SUSPENDED'), true));
      }
      if (subscription.status !== 'CANCELLED') {
        actions.appendChild(actionButton('Annuler', () => changeSubscription(subscription.id, 'CANCELLED'), true));
      }
      if (subscription.status === 'SUSPENDED') {
        let nextStatus = null;
        if (subscription.planCode === 'FREE') nextStatus = 'FREE';
        else if (subscription.planCode === 'OMNIKES_149' && !subscription.billingInterval && !subscription.expiresAt) nextStatus = 'LEGACY';
        else if (subscription.planCode === 'OMNIKES_249' && !subscription.billingInterval && subscription.expiresAt && Date.parse(subscription.expiresAt) > Date.now()) nextStatus = 'TRIAL';
        else if (subscription.billingInterval && subscription.expiresAt && Date.parse(subscription.expiresAt) > Date.now()) nextStatus = 'ACTIVE';
        if (nextStatus) actions.appendChild(actionButton('Réactiver', () => changeSubscription(subscription.id, nextStatus), false));
      }
      row.appendChild(actions);
      return row;
    });
    host.appendChild(makeTable(['Forfait','Statut','Période','Début','Expiration','Max. postes','Actions'], rows));
  };
  const renderInstallations = () => {
    const host = $('installations'); host.replaceChildren();
    if (!state.installations.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'Aucune installation enregistrée.'; host.appendChild(empty); return; }
    const rows = state.installations.map((installation) => {
      const row = document.createElement('tr');
      makeCell(row, installation.installationKey);
      makeCell(row, installation.id);
      makeCell(row, installation.appVersion || '—');
      const statusCell = makeCell(row, statusName(installation.status));
      const statusBadge = document.createElement('span');
      statusBadge.className = 'pill ' + (installation.status === 'ACTIVE' ? 'ok' : 'bad');
      statusBadge.textContent = statusName(installation.status);
      statusCell.replaceChildren(statusBadge);
      makeCell(row, formatDate(installation.activatedAt));
      makeCell(row, formatDate(installation.lastSeenAt));
      makeCell(row, formatDate(installation.revokedAt));
      const eventCount = state.events.filter((event) => event.installationId === installation.id).length;
      makeCell(row, String(eventCount) + ' événement(s) récent(s)');
      const actions = document.createElement('td'); actions.className = 'actions';
      if (installation.status === 'ACTIVE') {
        actions.appendChild(actionButton('Révoquer', async () => {
          if (!confirm('Révoquer cette installation ? Elle ne pourra plus synchroniser sa licence.')) return;
          await api('/operator/installations/' + encodeURIComponent(installation.id) + '/revoke', {
            method: 'POST', body: JSON.stringify({ reason: 'Révocation depuis le portail opérateur' })
          });
          await refreshAll();
        }, true));
      } else if (installation.status === 'REVOKED') {
        actions.appendChild(actionButton('Réactiver', async () => {
          if (!confirm('Réactiver cette installation ? Son abonnement doit être valide et son secret d’installation conservé.')) return;
          await api('/operator/installations/' + encodeURIComponent(installation.id) + '/reactivate', {
            method: 'POST', body: JSON.stringify({})
          });
          await refreshAll();
        }, false));
      }
      row.appendChild(actions);
      return row;
    });
    host.appendChild(makeTable(['Clé installation','ID interne','Version','Statut','Activation','Dernier contact','Révocation','Journal récent','Action'], rows));
  };
  const renderEvents = () => {
    const host = $('events'); host.replaceChildren();
    if (!state.events.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'Aucun événement récent.'; host.appendChild(empty); return; }
    const orgNames = new Map(state.organizations.map((organization) => [organization.id, organization.displayName]));
    const rows = state.events.map((event) => {
      const row = document.createElement('tr');
      makeCell(row, formatDate(event.createdAt));
      makeCell(row, orgNames.get(event.organizationId) || event.organizationId || '—');
      makeCell(row, event.eventType);
      makeCell(row, event.installationId || '—');
      makeCell(row, (event.actorType || '') + (event.actorId ? ' · ' + event.actorId : ''));
      makeCell(row, JSON.stringify(event.metadata || {}));
      return row;
    });
    host.appendChild(makeTable(['Date','Organisation','Événement','Installation ID','Acteur','Métadonnées'], rows));
  };
  const loadOrganizationDetails = async () => {
    if (!state.selected) return;
    const result = await api('/operator/organizations/' + encodeURIComponent(state.selected.id) + '/installations');
    state.installations = result.installations || [];
    $('selected-name').textContent = state.selected.displayName || state.selected.organizationKey;
    $('selected-key').textContent = state.selected.organizationKey;
    $('selected-installs').textContent = String(state.selected.activeInstallations || 0) + ' installation(s) active(s)';
    renderSubscriptions(); renderInstallations();
  };
  const selectOrganization = async (id) => {
    state.selected = state.organizations.find((organization) => organization.id === id) || null;
    $('empty-org').classList.toggle('hidden', Boolean(state.selected));
    $('org-panel').classList.toggle('hidden', !state.selected);
    renderOrganizations();
    if (state.selected) await loadOrganizationDetails();
  };
  const refreshAll = async () => {
    clearError();
    const results = await Promise.all([
      api('/operator/dashboard'),
      api('/operator/organizations'),
      api('/operator/events?limit=250')
    ]);
    state.dashboard = results[0] || {};
    state.organizations = results[1].organizations || [];
    state.events = results[2].events || [];
    if (state.selected) state.selected = state.organizations.find((organization) => organization.id === state.selected.id) || null;
    if (!state.selected && state.organizations.length) state.selected = state.organizations[0];
    renderStats(); renderOrganizations(); renderEvents();
    $('empty-org').classList.toggle('hidden', Boolean(state.selected));
    $('org-panel').classList.toggle('hidden', !state.selected);
    if (state.selected) await loadOrganizationDetails();
  };
  const changeSubscription = async (id, status) => {
    if (status === 'CANCELLED' && !confirm('Confirmer l’annulation de cet abonnement ?')) return;
    await api('/operator/subscriptions/' + encodeURIComponent(id), {
      method: 'PATCH',
      body: JSON.stringify({ status, reason: 'Mise à jour depuis le portail opérateur' })
    });
    await refreshAll();
  };
  $('refresh').addEventListener('click', () => refreshAll().catch((error) => showError(error.message)));
  $('create-org').addEventListener('submit', async (event) => {
    event.preventDefault(); clearError();
    try {
      const result = await api('/operator/organizations', {
        method: 'POST',
        body: JSON.stringify({ organizationKey: $('org-key').value.trim(), displayName: $('org-name').value.trim() })
      });
      $('create-org').reset();
      await refreshAll();
      const createdOrganization = result.organization || result;
      if (createdOrganization && createdOrganization.id) await selectOrganization(createdOrganization.id);
    } catch (error) { showError(error.message); }
  });
  const configureSubscriptionFields = () => {
    const status = $('sub-status').value;
    if (status === 'TRIAL') { $('sub-plan').value = 'OMNIKES_249'; $('sub-interval').value = ''; $('sub-expiry').value = ''; }
    else if (status === 'LEGACY') { $('sub-plan').value = 'OMNIKES_149'; $('sub-interval').value = ''; $('sub-expiry').value = ''; }
    else if (status === 'FREE') { $('sub-plan').value = 'FREE'; $('sub-interval').value = ''; $('sub-expiry').value = ''; }
    $('sub-plan').disabled = status !== 'ACTIVE';
    $('sub-interval').disabled = status !== 'ACTIVE';
    $('sub-expiry').disabled = status !== 'ACTIVE';
  };
  $('sub-status').addEventListener('change', configureSubscriptionFields);
  $('create-sub').addEventListener('submit', async (event) => {
    event.preventDefault(); clearError();
    if (!state.selected) { showError('Sélectionnez une organisation.'); return; }
    try {
      const status = $('sub-status').value;
      const startsValue = $('sub-start').value;
      const expiryValue = $('sub-expiry').value;
      if (!startsValue) throw new Error('La date de début est obligatoire.');
      if (status === 'ACTIVE' && (!expiryValue || !$('sub-interval').value)) throw new Error('Un abonnement actif exige une périodicité et une expiration.');
      const body = {
        status,
        planCode: $('sub-plan').value,
        billingInterval: status === 'ACTIVE' ? $('sub-interval').value : null,
        startsAt: new Date(startsValue).toISOString(),
        expiresAt: status === 'ACTIVE' ? new Date(expiryValue).toISOString() : null,
        maxInstallations: Number($('sub-max').value),
        operatorOverride: $('sub-override').checked
      };
      await api('/operator/organizations/' + encodeURIComponent(state.selected.id) + '/subscriptions', {
        method: 'POST', body: JSON.stringify(body)
      });
      $('create-sub').reset(); $('sub-start').value = toLocalInput(new Date()); configureSubscriptionFields();
      await refreshAll();
    } catch (error) { showError(error.message); }
  });

  $('create-payment').addEventListener('submit', async (event) => {
    event.preventDefault(); clearError();
    if (!state.selected) { showError('Sélectionnez une organisation.'); return; }
    const submitButton = $('create-payment').querySelector('button[type="submit"]');
    if (submitButton) submitButton.disabled = true;
    try {
      const result = await api('/operator/organizations/' + encodeURIComponent(state.selected.id) + '/payments', {
        method: 'POST',
        body: JSON.stringify({
          planCode: $('payment-plan').value,
          billingInterval: $('payment-interval').value,
          paymentMethod: $('payment-method').value,
          customerName: $('payment-customer-name').value.trim(),
          customerEmail: $('payment-customer-email').value.trim()
        })
      });
      if (result.status === 'CREATION_UNKNOWN') {
        $('payment-link').removeAttribute('href');
        $('payment-link').textContent = '';
        $('payment-link-summary').textContent = result.message || 'Vérification du paiement en cours. Ne relancez pas le paiement.';
        $('payment-link-result').classList.remove('hidden');
        return;
      }
      if (!result.checkoutUrl) throw new Error('La plateforme n’a pas renvoyé de lien de paiement.');
      $('payment-link').href = result.checkoutUrl;
      $('payment-link').textContent = result.checkoutUrl;
      $('payment-link-summary').textContent = 'Montant demandé : ' + result.amount + ' ' + result.currency + ' — statut : ' + result.status + (result.reused ? ' — lien existant réutilisé' : '');
      $('payment-link-result').classList.remove('hidden');
    } catch (error) { showError(error.message); }
    finally { if (submitButton) submitButton.disabled = false; }
  });
  $('copy-payment-link').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('payment-link').href);
      $('copy-payment-link').textContent = 'Copié';
    } catch { showError('Copie automatique indisponible. Copiez le lien affiché manuellement.'); }
  });
  $('create-code').addEventListener('submit', async (event) => {
    event.preventDefault(); clearError();
    try {
      if (!state.selected) throw new Error('Sélectionnez une organisation.');
      const expiresAt = $('code-expiry').value;
      if (!expiresAt) throw new Error('La date d’expiration du code est obligatoire.');
      const result = await api('/operator/activation-codes', {
        method: 'POST', body: JSON.stringify({ organizationId: state.selected.id, expiresAt: new Date(expiresAt).toISOString() })
      });
      const code = result.activationCode || result.code || '';
      if (!code) throw new Error('La plateforme n’a pas renvoyé le code d’activation.');
      $('activation-code').textContent = code;
      $('activation-code-result').classList.remove('hidden');
      await refreshAll();
    } catch (error) { showError(error.message); }
  });
  $('copy-code').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('activation-code').textContent); $('copy-code').textContent = 'Copié'; }
    catch { showError('Copie automatique indisponible. Sélectionnez le code et copiez-le manuellement.'); }
  });
  const now = new Date();
  const toLocalInput = (date) => {
    const pad = (value) => String(value).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth()+1) + '-' + pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  };
  $('sub-start').value = toLocalInput(now);
  $('code-expiry').value = toLocalInput(new Date(now.getTime() + 7 * 86400000));
  configureSubscriptionFields();
  logout();
})();
</script>
</body>
</html>`;
}
