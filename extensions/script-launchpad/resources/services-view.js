/* global acquireVsCodeApi, document, window, Element, HTMLElement */
(() => {
  const vscode = acquireVsCodeApi();
  const main = document.getElementById('services');
  const live = document.getElementById('live');
  const summary = document.getElementById('summary');
  const filter = document.getElementById('filter');
  const refresh = document.getElementById('refresh');
  const stopAll = document.getElementById('stop-all');
  const foldGroups = document.getElementById('fold-groups');

  // Every visit starts fully folded, so leaving the view and coming back
  // resets it. Only the filter text is remembered.
  const saved = vscode.getState();
  const folds = { group: new Map(), card: new Map(), type: new Map() };
  let query = typeof saved?.query === 'string' ? saved.query : '';
  filter.value = query;
  let lastState;
  let ticker;

  const saveState = () => vscode.setState({ query });

  // Inline SVG keeps the webview free of an icon font. Every icon draws with
  // currentColor, so it follows the theme like text does.
  const ICONS = {
    search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>',
    play: '<path d="M5 3.5v9l7-4.5z"/>',
    stop: '<rect x="4" y="4" width="8" height="8" rx="1.2"/>',
    restart: '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v3h-3"/>',
    open: '<path d="M9 3h4v4M13 3 7.5 8.5M11.5 9.5V13H3V4.5h3.5"/>',
    terminal: '<rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="m5 6.5 2 1.5-2 1.5M8.5 10H11"/>',
    copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M3.5 10.5h-1v-8h8v1"/>',
    // Collapse all and expand all, drawn like the VS Code tree toolbar.
    fold: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 8h5"/>',
    unfold: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 8h5M8 5.5v5"/>',
    refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.5v3h-3"/>',
    stopAll: '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/>',
    chevron: '<path d="m4 6 4 4 4-4"/>',
  };
  const svgMarkup = (name) => '<svg viewBox="0 0 16 16" focusable="false">' + ICONS[name] + '</svg>';
  for (const element of document.querySelectorAll('[data-icon]')) element.innerHTML = svgMarkup(element.dataset.icon);

  const phaseLabel = {
    idle: '未启动',
    starting: '启动中',
    running: '运行中',
    stopping: '停止中',
    failed: '异常退出',
    finished: '已完成',
    external: '外部运行中',
  };
  // A script running outside the extension counts as live: it shows in the
  // running section and keeps its folder marked.
  const isActive = (row) => row.phase === 'starting' || row.phase === 'running' || row.phase === 'stopping'
    || row.phase === 'external';
  const isServing = (row) => row.phase === 'running' || row.phase === 'external';

  const node = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };

  const icon = (name, className = 'icon') => {
    const element = node('span', className);
    element.setAttribute('aria-hidden', 'true');
    element.innerHTML = svgMarkup(name);
    return element;
  };

  const pad = (value) => String(value).padStart(2, '0');

  // Uptime of a running script: 04:09, or 1:04:09 after an hour.
  const clock = (milliseconds) => {
    const total = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    return (hours ? hours + ':' + pad(minutes) : pad(minutes)) + ':' + pad(total % 60);
  };

  // How long a script that ended ran: 18.2 秒, or 2 分 05 秒.
  const spent = (milliseconds) => milliseconds < 60_000
    ? (milliseconds / 1000).toFixed(1) + ' 秒'
    : Math.floor(milliseconds / 60_000) + ' 分 ' + pad(Math.floor(milliseconds / 1000) % 60) + ' 秒';

  // `scope` separates the copy of a row in the running section from the one in
  // its card, so focus can be restored to the right button after a render.
  const actionButton = (row, scope, name, iconName, title, tone) => {
    const button = node('button', 'icon-button ' + tone);
    button.type = 'button';
    button.title = title;
    button.dataset.action = name;
    button.dataset.service = row.serviceId;
    button.dataset.script = row.scriptName;
    button.dataset.focusKey = JSON.stringify([scope, row.id, name]);
    button.setAttribute('aria-label', title + ' · ' + row.scriptName);
    button.append(icon(iconName));
    return button;
  };

  // Secondary actions come first and only show on hover or keyboard focus, so
  // the always-visible primary action and stop stay at the right edge.
  const rowActions = (row, scope) => {
    // Starting a second copy of an outside run is offered on its card only,
    // not in the running section where open and stop matter.
    const has = (command) => row.commands.includes(command)
      && !(command === 'start' && row.phase === 'external' && scope === 'live');
    const secondary = [];
    const primary = [];
    if (has('showTerminal')) secondary.push(['showTerminal', 'terminal', '查看日志']);
    if (has('copy')) secondary.push(['copy', 'copy', '复制地址']);
    if (row.phase === 'failed' && has('restart')) {
      primary.push(['restart', 'restart', '重试', 'go']);
    } else {
      if (has('restart')) secondary.push(['restart', 'restart', '重启']);
      if (has('start')) {
        primary.push(row.phase === 'finished'
          ? ['start', 'restart', '重新运行', 'start']
          : ['start', 'play', '启动', 'start']);
      }
    }
    if (has('open')) primary.push(['open', 'open', '在浏览器中打开', 'go']);
    if (has('stop')) primary.push(['stop', 'stop', row.phase === 'external' ? '停止外部进程' : '停止', 'danger']);

    const actions = node('div', 'row-actions');
    for (const [name, iconName, title] of secondary) {
      actions.append(actionButton(row, scope, name, iconName, title, 'secondary'));
    }
    for (const [name, iconName, title, tone] of primary) {
      actions.append(actionButton(row, scope, name, iconName, title, tone));
    }
    return actions;
  };

  const uptime = (row) => {
    const time = node('span', 'uptime', clock(Date.now() - row.startedAt));
    time.dataset.started = String(row.startedAt);
    time.title = '已运行时长';
    return time;
  };

  const rowMeta = (row, scope) => {
    const meta = node('div', 'row-meta');
    if (isServing(row) && row.address) {
      const address = row.address.replace(/^https?:\/\//, '');
      if (row.commands.includes('open')) {
        const link = actionButton(row, scope, 'open', 'open', '在浏览器中打开 ' + row.address, 'address');
        link.replaceChildren(node('span', 'address-text', address));
        meta.append(link);
      } else {
        meta.append(node('code', 'address', address));
      }
    } else if (row.phase === 'running') {
      meta.append(node('span', '', '地址未识别'));
    }

    if (row.phase === 'external') {
      const note = node('span', 'external-note', '外部 · 进程 ' + row.pid);
      note.title = '在扩展之外启动，看不到它的日志';
      meta.append(note);
    } else if (row.phase === 'starting') {
      meta.append(node('span', '', '正在启动…'));
    } else if (row.phase === 'stopping') {
      meta.append(node('span', '', '正在停止…'));
    } else if (row.phase === 'failed') {
      const failure = node('span', 'failure', row.detail ?? phaseLabel.failed);
      failure.title = row.detail ?? '';
      meta.append(failure);
    } else if (row.phase === 'finished') {
      meta.append(node('span', '', '已完成'));
    }

    if (row.startedAt && row.phase !== 'stopping') meta.append(uptime(row));
    if (row.duration !== undefined) meta.append(node('span', 'uptime', '用时 ' + spent(row.duration)));
    return meta.childElementCount ? meta : undefined;
  };

  // One script inside a type card: the full script name, the command it runs
  // and its state. `packageName` prefixes rows in the running section.
  const renderRow = (row, scope, packageName) => {
    const line = node('div', 'script-row');
    line.dataset.id = row.id;
    line.dataset.phase = row.phase;

    const head = node('div', 'script-head');
    const dot = node('span', 'status-dot');
    dot.setAttribute('aria-hidden', 'true');
    const title = node('span', 'script-title');
    if (packageName) {
      const owner = node('span', 'script-package', packageName);
      owner.title = packageName;
      title.append(owner);
    }
    const name = node('span', 'script-name', row.scriptName);
    name.title = row.scriptName;
    title.append(name);
    if (row.alias) title.append(node('span', 'chip alias', row.alias));
    if (row.lastUsed && scope === 'card') title.append(node('span', 'chip last-used', '上次'));
    title.append(node('span', 'visually-hidden', '，' + phaseLabel[row.phase]));
    head.append(dot, title, rowActions(row, scope));
    line.append(head);

    const command = node('div', 'script-command');
    command.title = row.command;
    command.append(node('span', 'prompt', '$'), node('span', 'command-text', row.command));
    line.append(command);

    const meta = rowMeta(row, scope);
    if (meta) line.append(meta);
    return line;
  };

  // Everything starts folded; a choice made in this visit wins, and a filter
  // opens every fold that holds a match.
  const disclosure = (kind, id, className, forced) => {
    const details = node('details', className);
    details.open = forced || (folds[kind].get(id) ?? false);
    details.dataset.foldKind = kind;
    details.dataset.foldId = id;
    return details;
  };

  const disclosureHeading = (kind, id, className) => {
    const heading = node('summary', 'disclosure ' + className);
    heading.dataset.focusKey = JSON.stringify([kind, id]);
    heading.append(icon('chevron', 'icon chevron'));
    return heading;
  };

  const counter = (rows, className) => {
    const running = rows.filter(isServing).length;
    const count = node('span', className, (running ? running + ' / ' : '') + rows.length);
    count.classList.toggle('is-live', running > 0);
    count.setAttribute('aria-label', running + ' 个运行中，共 ' + rows.length + ' 个脚本');
    return count;
  };

  const typeClasses = (card, rows) => {
    card.classList.toggle('has-live', rows.some((row) => row.phase === 'running'));
    card.classList.toggle('has-external', rows.some((row) => row.phase === 'external'));
    card.classList.toggle('has-pending', rows.some((row) => row.phase === 'starting' || row.phase === 'stopping'));
    card.classList.toggle('has-failed', rows.some((row) => row.phase === 'failed'));
  };

  // A script of its own is a card holding only that script, so unrelated
  // scripts are never forced together.
  const singleCard = (row) => {
    const card = node('section', 'type-card single');
    typeClasses(card, [row]);
    card.append(renderRow(row, 'card'));
    return card;
  };

  // Scripts of one type, such as dev, dev:test and dev:us, share a card titled
  // with the type. It folds like a package; its border reflects the liveliest
  // script inside, so a folded card still shows what runs.
  const typeCard = (owner, section, forced) => {
    const id = owner.id + '\u0000' + section.type;
    const card = disclosure('type', id, 'type-card', forced);
    typeClasses(card, section.rows);
    const head = disclosureHeading('type', id, 'type-head');
    head.append(node('span', 'type-name', section.type), counter(section.rows, 'type-count'));
    const body = node('div', 'type-body');
    body.append(...section.rows.map((row) => renderRow(row, 'card')));
    card.append(head, body);
    return card;
  };

  // Every type with several scripts gets a folding card, every other script a
  // card of its own, in the order the package lists them.
  const renderSections = (owner, body, forced) => {
    const cards = node('div', 'type-cards');
    for (const section of owner.sections) {
      if (section.rows.length > 1) cards.append(typeCard(owner, section, forced));
      else cards.append(singleCard(section.rows[0]));
    }
    body.append(cards);
  };

  const cardRows = (card) => card.sections.flatMap((section) => section.rows);

  // A package's own favicon, or a lettered badge whose colour is derived from
  // the name, so every project has a recognisable icon of the same size.
  const avatar = (name, iconUri) => {
    if (iconUri) {
      const image = node('img', 'avatar avatar-image');
      image.src = iconUri;
      image.alt = '';
      image.setAttribute('aria-hidden', 'true');
      return image;
    }
    const bare = name.replace(/^@[^/]+\//, '');
    const letter = (bare.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase();
    const badge = node('span', 'avatar avatar-letter', letter);
    badge.setAttribute('aria-hidden', 'true');
    let hash = 0;
    for (const character of name) hash = (hash * 31 + character.codePointAt(0)) >>> 0;
    // Set through the CSSOM, which the content security policy allows.
    badge.style.setProperty('--hue', String(hash % 360));
    return badge;
  };

  // The heading of a package: its name in original case, and its path or the
  // workspace folder it lives in when that adds information.
  const packageHeading = (heading, card, hint) => {
    const title = node('span', 'service-name', card.name);
    title.title = card.directory;
    heading.append(avatar(card.name, card.icon), title);
    if (hint) {
      const path = node('span', 'service-path', hint);
      path.title = hint;
      heading.append(path);
    }
    heading.append(counter(cardRows(card), 'card-count'));
  };

  const renderCard = (card, forced) => {
    const rows = cardRows(card);
    const article = node('article', 'card');
    article.dataset.id = card.id;
    article.classList.toggle('has-live', rows.some(isActive));
    const details = disclosure('card', card.id, 'card-disclosure', forced);
    const heading = disclosureHeading('card', card.id, 'card-heading');
    packageHeading(heading, card, card.relativePath === '.' ? '' : card.relativePath);
    details.append(heading);

    const body = node('div', 'card-details');
    renderSections(card, body, forced);
    details.append(body);
    article.append(details);
    return article;
  };

  // Every word of the filter has to appear in the script name, its label or
  // command, or in the package name or path.
  const matches = (words, card, row) => {
    if (!words.length) return true;
    const text = [row.scriptName, row.alias ?? '', row.command, card.name, card.relativePath].join(' ').toLowerCase();
    return words.every((word) => text.includes(word));
  };

  const filterGroups = (groups, words) => groups.map((group) => ({
    ...group,
    cards: group.cards.map((card) => ({
      ...card,
      sections: card.sections
        .map((section) => ({ ...section, rows: section.rows.filter((row) => matches(words, card, row)) }))
        .filter((section) => section.rows.length),
    })).filter((card) => card.sections.length),
  })).filter((group) => group.cards.length);

  const renderLive = (groups) => {
    const rows = groups.flatMap((group) => group.cards.flatMap((card) => card.sections
      .flatMap((section) => section.rows).filter(isActive).map((row) => [row, card.name])));
    live.hidden = !rows.length;
    if (!rows.length) {
      live.replaceChildren();
      return;
    }
    const heading = node('div', 'live-heading');
    heading.append(node('span', 'live-title', '运行中'), node('span', 'live-count', String(rows.length)));
    live.replaceChildren(heading, ...rows.map(([row, packageName]) => renderRow(row, 'live', packageName)));
  };

  const updateGroupToggle = () => {
    const all = [...main.querySelectorAll('details[data-fold-kind]')];
    const anyOpen = all.some((details) => details.open);
    const label = anyOpen ? '折叠全部' : '展开全部';
    foldGroups.disabled = !all.length;
    foldGroups.title = label;
    foldGroups.setAttribute('aria-label', label);
    foldGroups.querySelector('[data-icon]').innerHTML = svgMarkup(anyOpen ? 'fold' : 'unfold');
  };

  // The uptime ticks only while something shows one.
  const updateTicker = () => {
    const ticking = document.querySelector('[data-started]');
    if (ticking && !ticker) {
      ticker = window.setInterval(() => {
        const now = Date.now();
        for (const element of document.querySelectorAll('[data-started]')) {
          element.textContent = clock(now - Number(element.dataset.started));
        }
      }, 1000);
    } else if (!ticking && ticker) {
      window.clearInterval(ticker);
      ticker = undefined;
    }
  };

  const render = (state) => {
    const { groups, active, running, scanning, message } = state;
    const allRows = groups.flatMap((group) => group.cards.flatMap((card) => card.sections.flatMap((section) => section.rows)));
    const summaryText = running ? running + ' 个脚本运行中' : allRows.length ? '共 ' + allRows.length + ' 个脚本' : '';
    if (summary.textContent !== summaryText) summary.textContent = summaryText;
    refresh.disabled = scanning || Boolean(message);
    refresh.classList.toggle('spinning', scanning);
    stopAll.disabled = !active;
    stopAll.title = active ? '停止当前窗口的全部脚本（' + active + ' 个）' : '没有需要停止的脚本';
    filter.disabled = !allRows.length;
    main.setAttribute('aria-busy', String(scanning));

    const focused = document.activeElement;
    const restoreFocus = document.hasFocus() && (main.contains(focused) || live.contains(focused))
      && focused instanceof HTMLElement;
    const focusKey = restoreFocus ? focused.dataset.focusKey : undefined;
    const focusedCard = restoreFocus ? focused.closest('.card')?.dataset.id : undefined;
    const focusedGroup = restoreFocus ? focused.closest('.group')?.dataset.foldId : undefined;

    renderLive(groups);

    if (!allRows.length) {
      const text = message ?? (scanning ? '正在发现脚本…' : '打开包含 package.json 脚本的工作区，或在设置中指定启动脚本。');
      main.replaceChildren(node('p', 'empty', text));
      updateGroupToggle();
      updateTicker();
      return;
    }

    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = filterGroups(groups, words);
    if (!shown.length) {
      main.replaceChildren(node('p', 'empty', '没有匹配「' + query.trim() + '」的脚本。'));
      updateGroupToggle();
      updateTicker();
      return;
    }

    // While filtering every match is visible; the saved folds stay untouched.
    const forced = words.length > 0;
    const sections = shown.map((group) => {
      const rows = group.cards.flatMap(cardRows);
      const section = disclosure('group', group.id, 'group', forced);
      // A folder that holds a single package shows that package directly, so
      // the same name is not nested twice. Filtering never changes the level.
      const only = groups.find((item) => item.id === group.id)?.cards.length === 1 ? group.cards[0] : undefined;
      if (only) {
        section.classList.add('package-group');
        section.classList.toggle('has-live', rows.some(isActive));
        const heading = disclosureHeading('group', group.id, 'group-heading package-heading');
        const hint = only.relativePath !== '.' ? group.name + ' / ' + only.relativePath
          : only.name !== group.name ? group.name : '';
        packageHeading(heading, only, hint);
        const body = node('div', 'card-details');
        renderSections(only, body, forced);
        section.append(heading, body);
        return section;
      }

      section.classList.toggle('has-live', rows.some(isActive));
      const heading = disclosureHeading('group', group.id, 'group-heading');
      const name = node('span', 'group-name', group.name);
      name.title = group.name;
      // The folder shows the root package's favicon when it has one.
      const root = groups.find((item) => item.id === group.id)?.cards.find((card) => card.relativePath === '.');
      heading.append(avatar(group.name, root?.icon), name, counter(rows, 'group-count'));
      section.append(heading);
      // Like a directory tree: the root package's scripts sit directly in the
      // folder, every other package is one level below with its path.
      const body = node('div', 'group-body');
      for (const card of group.cards) {
        if (card.relativePath === '.') renderSections(card, body, forced);
        else body.append(renderCard(card, forced));
      }
      section.append(body);
      return section;
    });
    main.replaceChildren(...sections);
    updateGroupToggle();
    updateTicker();

    if (restoreFocus) {
      const matching = focusKey && [...document.querySelectorAll('[data-focus-key]')]
        .find((item) => item.dataset.focusKey === focusKey && item.getClientRects().length);
      const card = [...main.querySelectorAll('.card')].find((item) => item.dataset.id === focusedCard);
      const group = [...main.querySelectorAll('.group')].find((item) => item.dataset.foldId === focusedGroup);
      (matching || card?.querySelector('.card-heading') || group?.querySelector('.group-heading'))
        ?.focus({ preventScroll: true });
    }
  };

  const rerender = () => {
    if (lastState) render(lastState);
  };

  filter.addEventListener('input', () => {
    query = filter.value;
    saveState();
    rerender();
  });

  filter.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !filter.value) return;
    filter.value = '';
    query = '';
    saveState();
    rerender();
    event.stopPropagation();
  });

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const source = event.target;
    if (source.closest('#fold-groups')) {
      const all = [...main.querySelectorAll('details[data-fold-kind]')];
      const open = all.every((details) => !details.open);
      for (const details of all) {
        details.open = open;
        folds[details.dataset.foldKind].set(details.dataset.foldId, open);
      }
      saveState();
      updateGroupToggle();
      return;
    }
    const heading = source.closest('summary.disclosure');
    if (heading) {
      event.preventDefault();
      const details = heading.parentElement;
      const { foldKind, foldId } = details.dataset;
      details.open = !details.open;
      folds[foldKind].set(foldId, details.open);
      saveState();
      updateGroupToggle();
      return;
    }
    const button = source.closest('button[data-action]');
    if (button && !button.disabled) {
      vscode.postMessage({
        type: 'action',
        action: button.dataset.action,
        serviceId: button.dataset.service,
        scriptName: button.dataset.script,
      });
    }
  });

  window.addEventListener('message', ({ data }) => {
    if (data?.type !== 'state') return;
    lastState = data;
    render(data);
  });
  vscode.postMessage({ type: 'ready' });
})();
