// Detects the repo + branch on GitHub pages, injects a "Checkout locally" button next to the
// branch, and answers the popup's detect/open messages. A click goes to the background service
// worker, which talks to mmco.app over native messaging; the button then mirrors the run's state
// (spinner while it runs, then checked out / failed). Without the host it falls back to an
// mmco:// URL. A pull request also gets "Claude it locally" (a seeded local stack, no fallback
// either). Pull request lists also get an "Approve" button per row, which has no fallback:
// the approval is submitted by mmco.app with the local gh login.
(() => {
  const BUTTON_CLASS = 'mmco-button';

  const checkoutUrl = (repo, branch) =>
    `mmco://checkout?repo=${encodeURIComponent(repo)}&branch=${encodeURIComponent(branch)}`;

  // Navigating an anchor to a custom scheme is what triggers Chrome's "Open mmco?" prompt,
  // with its "Always allow" checkbox. window.open and location.href are less reliable for it.
  const openUrl = (url) => {
    const a = document.createElement('a');
    a.href = url;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // ---------------------------------------------------------------- background port

  let port = null;
  const buttons = new Set();

  const connect = () => {
    if (port) return port;
    try {
      port = chrome.runtime.connect({ name: 'mmco' });
    } catch {
      return null; // extension reloaded: this page's context is gone
    }
    port.onMessage.addListener((message) => { for (const button of buttons) button.receive(message); });
    port.onDisconnect.addListener(() => { port = null; });
    return port;
  };

  const send = (message) => {
    const p = connect();
    if (!p) return false;
    try { p.postMessage(message); return true; } catch { port = null; return false; }
  };

  // ---------------------------------------------------------------- detection

  const repoFromPath = () => {
    const m = location.pathname.match(/^\/([^/]+)\/([^/]+)/);
    if (!m) return null;
    const owner = m[1];
    const repo = m[2];
    if (['orgs', 'settings', 'marketplace', 'explore', 'notifications', 'topics', 'search'].includes(owner)) return null;
    return `${owner}/${repo}`;
  };

  const decodeBranch = (raw) => {
    try { return decodeURIComponent(raw); } catch { return raw; }
  };

  // PR header, current React layout: the head branch is the BranchName link whose wrapper holds
  // the "copy head branch name" icon button as a direct child; the base branch has none. The
  // header's container class is a hashed CSS-module name that GitHub renames, so the whole page
  // is searched. The first match is the visible header, the second the hidden sticky one.
  // Classic layout: .head-ref.
  const prHead = () => {
    for (const link of document.querySelectorAll('a[data-component="BranchName"]')) {
      if (link.parentElement.querySelector(':scope > button .octicon-copy')) {
        return { branch: link.textContent.trim(), anchor: link.parentElement };
      }
    }
    const classic = document.querySelector('.head-ref');
    if (classic) {
      const text = classic.textContent.trim();
      return { branch: text.includes(':') ? text.split(':').pop() : text, anchor: classic };
    }
    return null;
  };

  const detect = () => {
    const repo = repoFromPath();
    if (!repo) return null;
    const path = location.pathname.replace(/^\/[^/]+\/[^/]+/, '');

    if (/^\/pull\/\d+/.test(path)) {
      const head = prHead();
      return head ? { repo, branch: head.branch, kind: 'pull', anchor: head.anchor } : { repo, branch: '', kind: 'pull' };
    }
    const tree = path.match(/^\/(?:tree|blob|commits)\/([^?#]+)/);
    if (tree) {
      // A branch may contain slashes (feat/MM-1) and a file path follows on blob pages; the
      // branch picker button carries the exact ref.
      const picker = document.querySelector('[data-hotkey="w"] span, button#branch-picker-repos-header-ref-selector span[class*="Text"]');
      const branch = picker?.textContent.trim() || decodeBranch(tree[1]).split('/').slice(0, 2).join('/');
      return { repo, branch, kind: 'tree' };
    }
    const compare = path.match(/^\/compare\/(?:[^.]+\.\.\.)?([^?#]+)/);
    if (compare) return { repo, branch: decodeBranch(compare[1]), kind: 'compare' };

    return { repo, branch: '', kind: 'repo' };
  };

  // ---------------------------------------------------------------- button

  const LABELS = {
    idle: 'Checkout locally',
    running: 'Checking out…',
    post: 'Post-checkout…',
    done: 'Checked out',
    failed: 'Failed',
    stopped: 'Stopped',
  };
  const FALLBACK_SPIN_MS = 4000;

  const sameRun = (state, repo, branch) =>
    (state.repo || '').toLowerCase() === repo.toLowerCase() && (state.branch || '') === branch;

  const makeButton = (repo, branch, compact) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = BUTTON_CLASS + (compact ? ' mmco-button--compact' : '');
    button.dataset.state = 'idle';
    const icon = document.createElement('span');
    icon.className = 'mmco-icon';
    const label = document.createElement('span');
    label.className = 'mmco-label';
    button.append(icon, label);

    let fallbackTimer = 0;
    const set = (state, text, title) => {
      button.dataset.state = state;
      label.textContent = compact ? 'mmco' : text;
      button.title = title || `mmco: check out ${branch} in your local ${repo}`;
    };
    set('idle', LABELS.idle);

    const entry = {
      button,
      receive(message) {
        if (message.type === 'run' && message.state) {
          const state = message.state;
          if (!sameRun(state, repo, branch)) return;
          window.clearTimeout(fallbackTimer);
          const detail = [state.phase && `phase: ${state.phase}`, state.message, ...(state.warnings || [])].filter(Boolean).join('\n');
          switch (state.status) {
            case 'running':
              set('running', state.phase === 'post-checkout' ? LABELS.post : LABELS.running, `mmco: ${detail}`);
              break;
            case 'done':
              set('done', LABELS.done, `mmco: ${state.landed || branch} checked out in ${state.path || repo}${detail ? '\n' + detail : ''}`);
              break;
            case 'failed':
              set('failed', LABELS.failed, `mmco: ${detail || 'failed'}\nClick to retry.`);
              break;
            case 'stopped':
              set('stopped', LABELS.stopped, 'mmco: run stopped. Click to retry.');
              break;
            default:
              set('idle', LABELS.idle);
          }
        } else if (message.type === 'checkout-fallback' && sameRun(message, repo, branch)) {
          openUrl(checkoutUrl(repo, branch));
          set('running', LABELS.running, 'mmco: handed to mmco.app (no progress without the native host)');
          window.clearTimeout(fallbackTimer);
          fallbackTimer = window.setTimeout(() => set('idle', LABELS.idle), FALLBACK_SPIN_MS);
        }
      },
    };
    buttons.add(entry);

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (button.dataset.state === 'running') return;
      set('running', LABELS.running, 'mmco: starting…');
      if (!send({ type: 'checkout', repo, branch })) {
        openUrl(checkoutUrl(repo, branch));
        fallbackTimer = window.setTimeout(() => set('idle', LABELS.idle), FALLBACK_SPIN_MS);
      }
    });
    return button;
  };

  // "Slack it": copies the message set in the popup (default ":approved_stamp: <url> plz") to the
  // clipboard, to paste in Slack. {url} in the message is replaced by the pull request link, and
  // each {rdm} by its own random emoji, drawn again on every copy.
  const SLACK_RESET_MS = 3000;
  const SLACK_TEMPLATE_DEFAULT = ':approved_stamp: {url} plz';
  const SLACK_EMOJIS = [
    '🙏', '🚀', '✨', '🔥', '👀', '🎉', '💪', '🙌', '⚡', '🌟', '🍀', '🦄', '🐙', '🦊', '🐢', '🍕',
    '🍩', '☕', '🌈', '🎯', '🧠', '💡', '🛠️', '📦', '🔍', '🥳', '😇', '🤞', '👍', '💯', '🫶', '🌻',
  ];
  const randomEmoji = () => SLACK_EMOJIS[Math.floor(Math.random() * SLACK_EMOJIS.length)];

  const slackMessage = async (url) => {
    let template = '';
    try { ({ slackTemplate: template } = await chrome.storage.sync.get('slackTemplate')); } catch { /* extension reloaded */ }
    return (template || SLACK_TEMPLATE_DEFAULT).replaceAll('{url}', url).replaceAll('{rdm}', randomEmoji);
  };

  const makeSlackButton = (url, compact = false) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `${BUTTON_CLASS} mmco-button--slack${compact ? ' mmco-button--compact' : ''}`;
    const icon = document.createElement('span');
    icon.className = 'mmco-icon';
    const label = document.createElement('span');
    label.className = 'mmco-label';
    button.append(icon, label);

    let resetTimer = 0;
    const set = (state, labelText, title) => {
      button.dataset.state = state;
      label.textContent = labelText;
      button.title = title;
    };
    const idle = () => set('idle', 'Slack it', 'mmco: copy the Slack message for this pull request (edit it in the mmco popup)');
    idle();

    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      window.clearTimeout(resetTimer);
      try {
        const text = await slackMessage(url);
        await navigator.clipboard.writeText(text);
        set('done', 'Copied', `mmco: "${text}" copied`);
      } catch (error) {
        set('failed', 'Failed', `mmco: clipboard refused: ${error?.message || error}`);
      }
      resetTimer = window.setTimeout(idle, SLACK_RESET_MS);
    });
    return button;
  };

  // ---------------------------------------------------------------- Claude it locally

  // One control per pull request: the main button starts a stack (worktree, servers, an agent that
  // seeds data), then shows the address the agent returned and opens it. The caret next to it
  // holds the rest: the agent's "how to test", a terminal on its session, stop and clean. Every
  // action goes to mmco.app; the stack itself is owned by the mmco CLI and survives this page.
  const STACK_URL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/;
  const STACK_PHASES = {
    start: 'starting', worktree: 'worktree', install: 'installing', stack: 'starting the stack', agent: 'seeding data',
  };

  const showGuide = (title, text) => {
    document.querySelector('.mmco-guide')?.remove();
    const panel = document.createElement('div');
    panel.className = 'mmco-guide';
    const head = document.createElement('div');
    head.className = 'mmco-guide-head';
    const name = document.createElement('strong');
    name.textContent = title;
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copy';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; } catch { copy.textContent = 'Refused'; }
    });
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Close';
    close.addEventListener('click', () => panel.remove());
    head.append(name, copy, close);
    const body = document.createElement('pre');
    body.textContent = text || 'The agent left no explanation.';
    panel.append(head, body);
    document.body.appendChild(panel);
  };

  document.addEventListener('click', (event) => {
    for (const open of document.querySelectorAll('.mmco-stack-menu:not([hidden])')) {
      if (!open.parentElement.contains(event.target)) open.hidden = true;
    }
  });
  window.addEventListener('scroll', () => {
    for (const open of document.querySelectorAll('.mmco-stack-menu:not([hidden])')) open.hidden = true;
  }, { passive: true });

  const makeStackControl = (repo, pr, branch) => {
    const wrap = document.createElement('span');
    wrap.className = 'mmco-stack';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `${BUTTON_CLASS} mmco-button--claude`;
    const icon = document.createElement('span');
    icon.className = 'mmco-icon';
    const label = document.createElement('span');
    label.className = 'mmco-label';
    button.append(icon, label);
    const caret = document.createElement('button');
    caret.type = 'button';
    caret.className = `${BUTTON_CLASS} mmco-stack-caret`;
    caret.textContent = '▾';
    caret.title = 'mmco: how to test, discuss with the agent, stop';
    const menu = document.createElement('div');
    menu.className = 'mmco-stack-menu';
    menu.hidden = true;
    wrap.append(button, caret, menu);

    let current = { status: 'none' };
    const ask = (type, extra = {}) => send({ type, repo, pr, branch, ...extra });
    // A mmco.app older than this extension does not know the request and never reports a stack.
    const OUTDATED = 'mmco.app did not answer: it is older than this extension. Run install.sh in the mmco folder, then retry.';
    let unanswered = 0;
    const answered = () => { clearTimeout(unanswered); unanswered = 0; };
    const start = () => {
      render({ status: 'starting', phase: 'start' });
      if (!ask('claude-it')) return render({ status: 'failed', message: 'the mmco extension was reloaded: reload this page' });
      answered();
      unanswered = setTimeout(() => { unanswered = 0; render({ status: 'failed', message: OUTDATED }); }, 8000);
    };
    const stop = (force = false) => {
      render({ ...current, status: 'stopping' });
      ask('stack-stop', { force });
    };

    const items = () => {
      const list = [];
      const status = current.status;
      if (current.hasGuide) list.push([status === 'ready' ? 'How to test' : 'What the agent answered', () => ask('stack-guide')]);
      if (current.sessionId && status !== 'stopping') list.push(['Discuss with the agent', () => ask('stack-discuss')]);
      if (status === 'ready') list.push(['Start again', start]);
      if (status !== 'none') list.push(['Open the log', () => ask('stack-log')]);
      if (status === 'stopped') {
        list.push(['Discard the kept worktree', () => {
          if (window.confirm('mmco: discard the worktree of this pull request, with the uncommitted files and commits it holds?')) stop(true);
        }]);
      } else if (status !== 'none' && status !== 'stopping') {
        list.push(['Stop & clean', () => stop()]);
      }
      return list;
    };

    const set = (state, text, title) => {
      button.dataset.state = state;
      label.textContent = text;
      button.title = title;
    };

    function render(state) {
      current = state || { status: 'none' };
      const tail = (current.tail || []).slice(-3).join('\n');
      switch (current.status) {
        case 'starting':
          set('running', `Claude: ${STACK_PHASES[current.phase] || current.phase || 'starting'}…`, `mmco: ${tail || 'starting'}`);
          break;
        case 'ready': {
          let host = current.url || '';
          try { host = new URL(current.url).host; } catch { /* shown as is */ }
          set('done', `Ready to test · ${host}`, `mmco: open ${current.url}${current.message ? `\n${current.message}` : ''}`);
          break;
        }
        case 'failed':
          set('failed', 'Claude failed', `mmco: ${current.message || 'failed'}\nClick to retry.`);
          break;
        case 'stopping':
          set('running', 'Cleaning up…', 'mmco: stopping the stack and removing its worktree');
          break;
        case 'stopped':
          set('stopped', 'Stopped', `mmco: ${current.message || 'stopped'}`);
          break;
        default:
          set('idle', 'Claude it locally', `mmco: start a local stack for #${pr}, seeded by Claude, in a worktree of your ${repo}`);
      }
      caret.hidden = current.status === 'none';
      if (current.status === 'none') menu.hidden = true;
    }
    render(current);

    const entry = {
      button: wrap,
      receive(message) {
        if ((message.repo || '').toLowerCase() !== repo.toLowerCase()) return;
        if (message.type === 'error' && unanswered && /unknown message type/.test(message.message || '')) {
          answered();
          render({ status: 'failed', message: OUTDATED });
          return;
        }
        if (Number(message.pr) !== pr) return;
        if (message.type === 'stack' && message.state) { answered(); render(message.state); }
        else if (message.type === 'stack-guide') showGuide(`${repo}#${pr}`, message.guide || '');
      },
    };
    buttons.add(entry);

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const status = current.status;
      if (status === 'starting' || status === 'stopping') return;
      if (status === 'ready') {
        if (STACK_URL.test(current.url || '')) window.open(current.url, '_blank', 'noopener');
        return;
      }
      if (status === 'stopped') { menu.hidden = false; open(); return; }
      start();
    });

    function fill() {
      menu.replaceChildren(...items().map(([text, action]) => {
        const item = document.createElement('button');
        item.type = 'button';
        item.textContent = text;
        item.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          menu.hidden = true;
          action();
        });
        return item;
      }));
    }
    // GitHub's header clips what overflows it, so the menu is placed against the viewport.
    function open() {
      fill();
      const box = wrap.getBoundingClientRect();
      menu.style.top = `${box.bottom + 4}px`;
      menu.style.left = `${box.left}px`;
    }
    caret.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      menu.hidden = !menu.hidden;
      if (!menu.hidden) open();
    });
    return wrap;
  };

  const prUrl = () => {
    const m = location.pathname.match(/^\/[^/]+\/[^/]+\/pull\/\d+/);
    return m ? `${location.origin}${m[0]}` : null;
  };

  // ---------------------------------------------------------------- approve (PR lists)

  // One "Approve" button per pull request row of a repo's /pulls list and of the /issues
  // dashboard views, except on the viewer's own pull requests. The click goes to mmco.app, which
  // submits the approving review with the local gh login; nothing is approved from the extension.
  // The rows found are sent to mmco.app once, which asks GitHub who wrote each pull request and
  // whether the gh login approved it. Until it answers the button stays hidden (`pending`); then
  // it shows, turns into a small checkmark (already approved), or stays hidden (`own`: the gh
  // login wrote the pull request, which the page's markup does not always tell). A row of one's
  // own gets a "Slack it" button instead, to ask for the review.
  const APPROVE_LABELS = { pending: '', own: '', idle: 'Approve', running: 'Approving…', done: '', failed: 'Failed' };
  const PENDING_MAX_MS = 5000; // no answer from mmco.app: show the button, a click tells why
  const approvals = new Map(); // "owner/repo#number" (lowercase) -> {state, title}, survives GitHub's re-renders
  const asked = new Set(); // keys whose approval state was already requested from mmco.app

  const approvalKey = (repo, number) => `${repo.toLowerCase()}#${number}`;
  const viewerLogin = () => (document.querySelector('meta[name="user-login"]')?.content || '').toLowerCase();
  const onPullRequestList = () =>
    /^\/[^/]+\/[^/]+\/pulls(\/|$)/.test(location.pathname) || /^\/issues(\/|$)/.test(location.pathname);

  const rowAuthor = (row) => {
    const link = row.querySelector('a[data-testid="author-filter-link"], a[aria-label^="Filter by author "]');
    if (link) return link.textContent.trim().toLowerCase();
    for (const a of row.querySelectorAll('a[href*="author"]')) {
      let query = '';
      try { query = decodeURIComponent(new URL(a.href).search); } catch { continue; }
      const m = query.match(/author:"?(@?[\w-]+(?:\[bot\])?)/);
      if (m) return m[1].replace(/^@/, '').toLowerCase();
    }
    const user = row.querySelector('a[data-hovercard-type="user"]');
    return user ? user.textContent.trim().replace(/^@/, '').toLowerCase() : '';
  };

  const makeApproveButton = (repo, number, slack) => {
    const key = approvalKey(repo, number);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `${BUTTON_CLASS} mmco-button--compact mmco-button--approve`;
    const icon = document.createElement('span');
    icon.className = 'mmco-icon';
    const label = document.createElement('span');
    label.className = 'mmco-label';
    button.append(icon, label);

    const set = (state, title) => {
      approvals.set(key, { state, title });
      button.dataset.state = state;
      slack.hidden = state !== 'own';
      label.textContent = APPROVE_LABELS[state];
      button.title = title || `mmco: approve ${repo}#${number} as you (gh login of this Mac)`;
    };
    const known = approvals.get(key);
    set(known?.state || 'pending', known?.title);
    if (button.dataset.state === 'pending') {
      window.setTimeout(() => { if (button.dataset.state === 'pending') set('idle'); }, PENDING_MAX_MS);
    }

    const approvedTitle = `mmco: you approved ${repo}#${number}`;
    buttons.add({
      button,
      receive(message) {
        if (message.type === 'approval-states') {
          const mine = (message.states || []).find((state) => approvalKey(state.repo || '', state.number) === key);
          if (!mine || !['pending', 'idle'].includes(button.dataset.state)) return;
          if (mine.own) set('own');
          else if (mine.approved) set('done', approvedTitle);
          else set('idle');
          return;
        }
        if (message.type !== 'approved' || approvalKey(message.repo || '', message.number) !== key) return;
        if (message.ok) set('done', approvedTitle);
        else set('failed', `mmco: ${message.message || 'approval failed'}\nClick to retry.`);
      },
    });

    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!['idle', 'failed'].includes(button.dataset.state)) return;
      set('running', 'mmco: approving…');
      if (!send({ type: 'approve', repo, number })) {
        set('failed', 'mmco: the extension was reloaded, refresh the page.');
      }
    });
    return button;
  };

  const injectApprovals = () => {
    if (!onPullRequestList()) return;
    const me = viewerLogin();
    if (!me) return; // signed out: nobody to approve as
    const links = document.querySelectorAll(
      'a[data-hovercard-type="pull_request"], a[data-testid="listitem-title-link"], a[data-testid="issue-pr-title-link"]',
    );
    const unknown = [];
    for (const link of links) {
      let path = '';
      try { path = new URL(link.href).pathname; } catch { continue; }
      const m = path.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)$/);
      if (!m) continue;
      const row = link.closest('li, [role="listitem"], .js-issue-row');
      if (!row || row.querySelector('.mmco-button--approve, .mmco-button--slack')) continue;
      const heading = link.closest('h1, h2, h3, h4');
      const anchor = heading && row.contains(heading) ? heading : link;
      const repo = m[1];
      const number = Number(m[2]);
      const slack = makeSlackButton(`${location.origin}/${repo}/pull/${number}`, true);
      anchor.insertAdjacentElement('afterend', slack);
      if (rowAuthor(row) === me) continue; // the markup already tells: Slack it only, nothing to ask
      anchor.insertAdjacentElement('afterend', makeApproveButton(repo, number, slack));
      const key = approvalKey(repo, number);
      if (!asked.has(key)) unknown.push({ key, repo, number });
    }
    if (unknown.length && send({ type: 'approval-states', prs: unknown.map(({ repo, number }) => ({ repo, number })) })) {
      for (const { key } of unknown) asked.add(key);
    }
  };

  // Buttons removed by GitHub's re-renders stay in `buttons` until the next sweep.
  const sweep = () => { for (const entry of buttons) if (!entry.button?.isConnected) buttons.delete(entry); };

  const injectPullRequest = () => {
    const found = detect();
    if (!found || found.kind !== 'pull' || !found.anchor || !found.branch) return false;
    if (found.anchor.querySelector(`.${BUTTON_CLASS}`)) return false;
    found.anchor.appendChild(makeButton(found.repo, found.branch, false));
    const number = Number(location.pathname.match(/^\/[^/]+\/[^/]+\/pull\/(\d+)/)?.[1]);
    if (number) {
      found.anchor.appendChild(makeStackControl(found.repo, number, found.branch));
      send({ type: 'stack-status', repo: found.repo, pr: number });
    }
    const url = prUrl();
    if (url) found.anchor.appendChild(makeSlackButton(url));
    return found.repo;
  };

  const injectBranchList = () => {
    const repo = repoFromPath();
    if (!repo || !/^\/[^/]+\/[^/]+\/branches/.test(location.pathname)) return false;
    let added = false;
    for (const link of document.querySelectorAll('a[href*="/tree/"]')) {
      const row = link.closest('tr, li, [class*="BranchRow"]');
      if (!row || row.querySelector(`.${BUTTON_CLASS}`)) continue;
      const m = link.getAttribute('href').match(/\/tree\/(.+)$/);
      if (!m) continue;
      const branch = decodeBranch(m[1]);
      if (link.textContent.trim() !== branch) continue;
      link.insertAdjacentElement('afterend', makeButton(repo, branch, true));
      added = true;
    }
    return added ? repo : false;
  };

  const inject = () => {
    const repo = injectPullRequest() || injectBranchList();
    if (repo) send({ type: 'status', repo });
    injectApprovals();
  };

  globalThis.chrome?.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'detect') {
      const found = detect();
      sendResponse(found ? { repo: found.repo, branch: found.branch, kind: found.kind } : null);
    } else if (message?.type === 'open' && typeof message.url === 'string' && message.url.startsWith('mmco://')) {
      openUrl(message.url);
      sendResponse(true);
    }
    return false;
  });

  // GitHub is a soft-navigating SPA; re-inject on DOM changes, cheaply debounced.
  let scheduled = 0;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = window.setTimeout(() => { scheduled = 0; sweep(); inject(); }, 250);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  inject();
})();
