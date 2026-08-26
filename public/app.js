'use strict';

const ui = {
  loginView: document.querySelector('#login-view'), appView: document.querySelector('#app-view'),
  loginForm: document.querySelector('#login-form'), loginError: document.querySelector('#login-error'), loginButton: document.querySelector('#login-button'),
  forgotLink: document.querySelector('#forgot-link'), refreshButton: document.querySelector('#refresh-button'), containerList: document.querySelector('#container-list'),
  emptyState: document.querySelector('#empty-state'), emptyTitle: document.querySelector('#empty-title'), emptyCopy: document.querySelector('#empty-copy'),
  search: document.querySelector('#search-input'), systemAlert: document.querySelector('#system-alert'), lastChecked: document.querySelector('#last-checked'),
  schedule: document.querySelector('#schedule-label'), userButton: document.querySelector('#user-button'), userPopover: document.querySelector('#user-popover'),
  automationButton: document.querySelector('#automation-button'), automationDialog: document.querySelector('#automation-dialog'),
  apiKeyWarning: document.querySelector('#api-key-warning'), curlCommand: document.querySelector('#curl-command'), copyCommand: document.querySelector('#copy-command'),
  toast: document.querySelector('#toast'),
};

let config = null;
let currentUser = null;
let currentState = null;
let activeFilter = 'all';
let pollTimer = null;
let toastTimer = null;

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function boot() {
  try {
    config = await api('/api/config');
    ui.forgotLink.href = `${config.authServicePublicUrl}/forgot-password`;
    const session = await api('/api/auth/me');
    await showApp(session.user);
  } catch (error) {
    if (error.status === 401) showLogin();
    else showLogin(`Could not start Dockwatch: ${error.message}`);
  }
}

function showLogin(message = '') {
  clearTimeout(pollTimer);
  ui.appView.classList.add('hidden');
  ui.loginView.classList.remove('hidden');
  if (new URLSearchParams(location.search).get('login') === 'failed') message = 'That sign-in link is invalid or no longer active.';
  setLoginError(message);
}

async function showApp(user) {
  currentUser = user;
  ui.loginView.classList.add('hidden');
  ui.appView.classList.remove('hidden');
  const name = user.displayName || user.username;
  document.querySelector('#user-name').textContent = name;
  document.querySelector('#user-avatar').textContent = name.charAt(0).toUpperCase();
  document.querySelector('#popover-name').textContent = name;
  document.querySelector('#popover-username').textContent = `@${user.username}`;
  ui.curlCommand.textContent = `curl -X POST ${location.origin}/api/refetch \\\n  -H "Authorization: Bearer $REFETCH_API_KEY"`;
  ui.apiKeyWarning.classList.toggle('hidden', config.apiKeyConfigured);
  await loadState();
  schedulePoll(15000);
}

ui.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  setLoginError('');
  ui.loginButton.disabled = true;
  ui.loginButton.querySelector('span').textContent = 'Signing in…';
  try {
    const result = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: ui.loginForm.username.value, password: ui.loginForm.password.value }),
    });
    if (result.must_change_password && result.redirect) return location.assign(result.redirect);
    await showApp(result.user);
  } catch (error) {
    setLoginError(error.message);
  } finally {
    ui.loginButton.disabled = false;
    ui.loginButton.querySelector('span').textContent = 'Sign in';
  }
});

function setLoginError(message) {
  ui.loginError.textContent = message;
  ui.loginError.classList.toggle('hidden', !message);
}

async function loadState() {
  try {
    currentState = await api('/api/status');
    render();
    if (currentState.status === 'refreshing') schedulePoll(1800);
  } catch (error) {
    if (error.status === 401) return showLogin('Your session expired. Please sign in again.');
    showSystemAlert(error.message);
  }
}

function schedulePoll(delay) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    await loadState();
    schedulePoll(currentState?.status === 'refreshing' ? 1800 : 15000);
  }, delay);
}

function render() {
  if (!currentState) return;
  const summary = currentState.summary || {};
  document.querySelector('#metric-updates').textContent = summary.updates ?? 0;
  document.querySelector('#metric-current').textContent = summary.current ?? 0;
  document.querySelector('#metric-total').textContent = summary.total ?? 0;
  document.querySelector('#metric-attention').textContent = (summary.errors || 0) + (summary.unknown || 0);
  ui.lastChecked.textContent = currentState.lastCompletedAt
    ? `Last checked ${relativeTime(currentState.lastCompletedAt)} · ${formatDate(currentState.lastCompletedAt)}`
    : 'Waiting for the first registry check.';
  ui.schedule.textContent = currentState.nextScheduledAt ? `Next check ${relativeTime(currentState.nextScheduledAt)}` : 'Automatic checks off';

  const refreshing = currentState.status === 'refreshing';
  ui.refreshButton.disabled = refreshing;
  ui.refreshButton.querySelector('span').textContent = refreshing ? 'Checking…' : 'Check now';
  ui.refreshButton.querySelector('svg').classList.toggle('spin', refreshing);
  if (currentState.error) showSystemAlert(currentState.error);
  else if (refreshing) showSystemAlert('Checking the Docker host and registries now…', 'refreshing');
  else showSystemAlert('');
  renderContainers();
}

function renderContainers() {
  const query = ui.search.value.trim().toLowerCase();
  const containers = (currentState?.containers || []).filter((container) => {
    const filterMatch = activeFilter === 'all'
      || container.status === activeFilter
      || (activeFilter === 'attention' && ['error', 'unknown'].includes(container.status));
    const searchMatch = !query || [container.name, container.displayName, container.project, container.image, container.service]
      .filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
    return filterMatch && searchMatch;
  });

  ui.containerList.innerHTML = '';
  ui.emptyState.classList.toggle('hidden', containers.length > 0);
  if (!containers.length) {
    ui.emptyTitle.textContent = currentState?.containers?.length ? 'Nothing matches' : 'No containers found';
    ui.emptyCopy.textContent = currentState?.containers?.length ? 'Try another search or status filter.' : 'Run a check after connecting the Docker socket.';
    return;
  }

  let previousProject = null;
  for (const container of containers) {
    if (container.project !== previousProject) {
      const projectRow = document.createElement('tr');
      projectRow.className = 'project-row';
      projectRow.innerHTML = `<td colspan="5">${escapeHtml(container.project)}</td>`;
      ui.containerList.append(projectRow);
      previousProject = container.project;
    }
    const row = document.createElement('tr');
    row.className = 'container-row';
    const statusTitle = container.message ? ` title="${escapeAttr(container.message)}"` : '';
    const statusLabel = container.status === 'update' ? (container.updateKind === 'tag' ? 'New version' : 'New image') : container.status;
    row.innerHTML = `
      <td><div class="container-name"><span class="container-icon">${dockerIcon()}</span><span><span class="primary-text">${escapeHtml(container.displayName)}</span><span class="secondary-text">${escapeHtml(container.service || container.shortId)}</span></span></div></td>
      <td><span class="primary-text">${escapeHtml(container.image)}</span><span class="secondary-text">${escapeHtml(container.remoteDigest || container.repository || '')}</span></td>
      <td><span class="version">${escapeHtml(container.localTag || '—')}</span></td>
      <td><span class="version ${container.status === 'update' ? 'new' : ''}">${escapeHtml(container.remoteTag || '—')}</span></td>
      <td><span class="status-pill ${escapeAttr(container.status)}"${statusTitle}>${escapeHtml(statusLabel)}</span></td>`;
    ui.containerList.append(row);
  }
}

function showSystemAlert(message, className = '') {
  ui.systemAlert.textContent = message;
  ui.systemAlert.className = `system-alert ${className}`.trim();
  ui.systemAlert.classList.toggle('hidden', !message);
}

async function triggerRefresh() {
  ui.refreshButton.disabled = true;
  try {
    const result = await api('/api/refetch', { method: 'POST', body: '{}' });
    toast(result.accepted ? 'Registry check started' : 'A check is already running');
    currentState.status = 'refreshing';
    render();
    schedulePoll(800);
  } catch (error) {
    toast(error.message);
    ui.refreshButton.disabled = false;
  }
}

function setFilter(filter) {
  activeFilter = filter;
  document.querySelectorAll('.filter-tab').forEach((button) => button.classList.toggle('active', button.dataset.filter === filter));
  renderContainers();
}

document.querySelectorAll('[data-filter]').forEach((button) => button.addEventListener('click', () => setFilter(button.dataset.filter)));
ui.search.addEventListener('input', renderContainers);
ui.refreshButton.addEventListener('click', triggerRefresh);
ui.userButton.addEventListener('click', () => {
  const open = ui.userPopover.classList.toggle('hidden') === false;
  ui.userButton.setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('.user-menu')) {
    ui.userPopover.classList.add('hidden');
    ui.userButton.setAttribute('aria-expanded', 'false');
  }
});
document.querySelector('#logout-button').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST', body: '{}' }).catch(() => null);
  currentUser = null;
  clearTimeout(pollTimer);
  showLogin();
});
ui.automationButton.addEventListener('click', () => ui.automationDialog.showModal());
ui.copyCommand.addEventListener('click', async () => {
  await navigator.clipboard.writeText(ui.curlCommand.textContent);
  toast('Command copied');
});

function toast(message) {
  clearTimeout(toastTimer);
  ui.toast.textContent = message;
  ui.toast.classList.remove('hidden');
  toastTimer = setTimeout(() => ui.toast.classList.add('hidden'), 2400);
}

function relativeTime(value) {
  const delta = new Date(value).getTime() - Date.now();
  const absolute = Math.abs(delta);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (absolute < 60000) return formatter.format(Math.round(delta / 1000), 'second');
  if (absolute < 3600000) return formatter.format(Math.round(delta / 60000), 'minute');
  if (absolute < 86400000) return formatter.format(Math.round(delta / 3600000), 'hour');
  return formatter.format(Math.round(delta / 86400000), 'day');
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[character]));
}

function escapeAttr(value) { return escapeHtml(value); }
function dockerIcon() { return '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M5 11.5h22v9A6.5 6.5 0 0 1 20.5 27h-9A6.5 6.5 0 0 1 5 20.5v-9Z"/><path d="M9 7h4v4H9zm5 0h4v4h-4zm5 0h4v4h-4zM14 2.5h4V7h-4z"/></svg>'; }

boot();
