// Toolbar popup: shows the repo and branch detected on the current GitHub tab, the state of the
// last mmco run for that repo (live while it runs, through the background port), a Go button and a
// Stop button, and the "Claude it locally" stacks. Falls back to mmco:// URLs when the native host
// is unreachable.
const $ = (id) => document.getElementById(id);

const checkoutUrl = (repo, branch) =>
  `mmco://checkout?repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(branch)}`;

const activeTab = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
};

// On a GitHub page the content script clicks an anchor (reliable protocol prompt). Elsewhere
// there is no content script, so the tab itself navigates to the mmco:// URL.
const openUrl = async (tab, url) => {
  try {
    const ok = await chrome.tabs.sendMessage(tab.id, { type: 'open', url });
    if (ok) return;
  } catch {
    // no content script on this tab
  }
  await chrome.tabs.update(tab.id, { url });
};

// "Slack it" message, edited here and read by the content script on each click.
const SLACK_TEMPLATE_DEFAULT = ':approved_stamp: {url} plz';

const initSlackTemplate = async () => {
  const field = $('slack-template');
  field.placeholder = SLACK_TEMPLATE_DEFAULT;
  const { slackTemplate } = await chrome.storage.sync.get('slackTemplate');
  field.value = slackTemplate || SLACK_TEMPLATE_DEFAULT;
  field.addEventListener('input', () => {
    chrome.storage.sync.set({ slackTemplate: field.value.trim() });
  });
};

// Custom emojis of the {rdm} pool, one Slack shortcode per line. The list is about 14 KB, over the
// 8 KB per item of storage.sync, so it lives in storage.local. No stored list means the snapshot.
const parseEmojiNames = (text) =>
  [...new Set(text.split(/[\s,]+/).map((name) => name.replace(/^:+|:+$/g, '')).filter(Boolean))];

const initSlackEmojis = async () => {
  const field = $('slack-emojis');
  const show = (names) => { $('slack-emojis-count').textContent = String(names.length); };
  const { slackCustomEmojis } = await chrome.storage.local.get('slackCustomEmojis');
  const names = slackCustomEmojis?.length ? slackCustomEmojis : SLACK_CUSTOM_EMOJIS;
  field.value = names.join('\n');
  show(names);
  field.addEventListener('input', () => {
    const edited = parseEmojiNames(field.value);
    show(edited.length ? edited : SLACK_CUSTOM_EMOJIS);
    if (edited.length) chrome.storage.local.set({ slackCustomEmojis: edited });
    else chrome.storage.local.remove('slackCustomEmojis');
  });
  $('slack-emojis-reset').addEventListener('click', () => {
    chrome.storage.local.remove('slackCustomEmojis');
    field.value = SLACK_CUSTOM_EMOJIS.join('\n');
    show(SLACK_CUSTOM_EMOJIS);
  });
};

// Control / Logs tabs. The log tail only has a scroll height while its panel is shown, so it is
// pinned to the bottom again on every switch to it.
const scrollTail = () => { $('tail').scrollTop = $('tail').scrollHeight; };

const initTabs = () => {
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      for (const other of tabs) {
        const selected = other === tab;
        other.setAttribute('aria-selected', String(selected));
        $(other.getAttribute('aria-controls')).hidden = !selected;
      }
      if (tab.id === 'tab-logs') scrollTail();
    });
  }
};

// Stacks tab: every "Claude it locally" stack mmco.app knows, whatever the page.
const STACK_URL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/;
const stacks = new Map(); // "owner/repo#pr" (lowercase) -> state
const stackKey = (state) => `${(state.repo || '').toLowerCase()}#${state.pr}`;

const age = (iso) => {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (Number.isNaN(minutes)) return '';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

const renderStacks = (port) => {
  const list = [...stacks.values()].filter((state) => state.status && state.status !== 'none')
    .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  $('tab-stacks').textContent = list.length ? `Stacks (${list.length})` : 'Stacks';
  $('stacks-empty').hidden = list.length > 0;
  $('stop-all').hidden = list.length === 0;
  $('stacks').replaceChildren(...list.map((state) => {
    const { repo, pr } = state;
    const row = document.createElement('div');
    row.className = 'stack';
    const title = document.createElement('div');
    title.className = 'stack-title';
    const name = document.createElement('span');
    name.textContent = `${repo}#${pr}`;
    const status = document.createElement('span');
    status.textContent = [state.status === 'starting' ? (state.phase || 'starting') : state.status, age(state.startedAt)].filter(Boolean).join(' · ');
    title.append(name, status);
    const note = document.createElement('p');
    note.className = 'stack-note';
    note.textContent = state.status === 'ready' ? state.url : (state.message || '');
    const actions = document.createElement('div');
    actions.className = 'actions';
    const add = (text, kind, action) => {
      const button = document.createElement('button');
      button.textContent = text;
      if (kind) button.className = kind;
      button.addEventListener('click', action);
      actions.appendChild(button);
    };
    if (state.status === 'ready' && STACK_URL.test(state.url || '')) add('Open', '', () => chrome.tabs.create({ url: state.url }));
    if (state.hasGuide) add('How to test', 'quiet', () => port.postMessage({ type: 'stack-guide', repo, pr }));
    if (state.sessionId && state.status !== 'stopping') add('Discuss', 'quiet', () => port.postMessage({ type: 'stack-discuss', repo, pr }));
    if (state.status === 'stopped') {
      add('Discard worktree', 'danger', () => {
        if (window.confirm(`Discard the worktree of ${repo}#${pr}, with the uncommitted files and commits it holds?`)) {
          port.postMessage({ type: 'stack-stop', repo, pr, force: true });
        }
      });
    } else if (state.status !== 'stopping') {
      add('Stop & clean', 'danger', () => port.postMessage({ type: 'stack-stop', repo, pr }));
    }
    row.append(title, note, actions);
    return row;
  }));
};

const STATUS_TEXT = { none: '', running: 'running', done: 'checked out', failed: 'failed', stopped: 'stopped' };

const render = (state) => {
  const status = state?.status || 'none';
  document.body.dataset.status = status;
  $('status-text').textContent = STATUS_TEXT[status] ?? status;
  $('phase').textContent = status === 'none' ? '–' : (state.phase || '–');
  if (state?.branch) $('branch').textContent = state.branch;
  $('tail').textContent = (state?.tail || []).join('\n');
  scrollTail();
  const notes = [state?.message, ...(state?.warnings || [])].filter(Boolean);
  if (notes.length) $('hint').textContent = notes.join(' ');
};

const init = async () => {
  const tab = await activeTab();
  let found = null;
  if (tab && /^https:\/\/github\.com\//.test(tab.url || '')) {
    try { found = await chrome.tabs.sendMessage(tab.id, { type: 'detect' }); } catch { found = null; }
  }

  if (found?.repo) {
    $('repo').textContent = found.repo;
    $('branch').textContent = found.branch || 'default branch';
    $('branch-input').value = found.branch || '';
    $('go').disabled = false;
    $('hint').textContent = found.branch
      ? 'Edit the branch above to check out another one of this repo.'
      : 'No branch on this page: the default branch (develop/main) will be checked out.';
  } else {
    $('hint').textContent = 'Open a GitHub repository, pull request or branch page to detect what to check out.';
  }

  const port = chrome.runtime.connect({ name: 'mmco' });
  port.onMessage.addListener((message) => {
    switch (message.type) {
      case 'run':
        if (found?.repo && (message.repo || '').toLowerCase() === found.repo.toLowerCase()) render(message.state);
        break;
      case 'stacks':
        stacks.clear();
        for (const state of message.stacks || []) stacks.set(stackKey(state), state);
        renderStacks(port);
        break;
      case 'stack':
        if (message.state) stacks.set(stackKey({ repo: message.repo, pr: message.pr }), { ...message.state, repo: message.repo, pr: message.pr });
        renderStacks(port);
        break;
      case 'stack-guide':
        $('guide').hidden = false;
        $('guide').textContent = `${message.repo}#${message.pr}\n\n${message.guide || 'The agent left no explanation.'}`;
        break;
      case 'host-error':
        $('error').textContent = `mmco.app host unreachable: ${message.message} `
          + `This extension's id is ${message.extensionId}. Run ./install.sh --extension-id ${message.extensionId} in ~/tools/mmco, then reload the extension.`;
        break;
      case 'checkout-fallback':
        openUrl(tab, checkoutUrl(message.repo, message.branch));
        break;
      case 'open-log-fallback':
        openUrl(tab, 'mmco://log');
        break;
      default:
        break;
    }
  });
  if (found?.repo) port.postMessage({ type: 'status', repo: found.repo });
  port.postMessage({ type: 'stacks' });
  $('stop-all').addEventListener('click', () => {
    if (window.confirm('Stop every stack and remove its worktree?')) port.postMessage({ type: 'stack-stop-all' });
  });

  $('go').addEventListener('click', () => {
    if (!found?.repo) return;
    const branch = $('branch-input').value.trim();
    $('branch').textContent = branch || 'default branch';
    render({ status: 'running', phase: 'start', branch });
    port.postMessage({ type: 'checkout', repo: found.repo, branch });
  });
  $('stop').addEventListener('click', () => {
    if (!found?.repo) return;
    port.postMessage({ type: 'stop', repo: found.repo });
  });
  $('branch-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('go').click(); });
  $('settings').addEventListener('click', async () => { await openUrl(tab, 'mmco://settings'); window.close(); });
  $('config').addEventListener('click', async () => { await openUrl(tab, 'mmco://config'); window.close(); });
  $('log').addEventListener('click', () => { port.postMessage({ type: 'open-log', repo: found?.repo || '' }); });
};

initTabs();
initSlackTemplate();
initSlackEmojis();
init();
