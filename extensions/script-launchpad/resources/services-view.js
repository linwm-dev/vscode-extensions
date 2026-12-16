/* global acquireVsCodeApi, document, window, Element, HTMLElement */
(() => {
  const vscode = acquireVsCodeApi();
  const main = document.getElementById('services');
  const summary = document.getElementById('summary');
  const refresh = document.getElementById('refresh');
  const stopAll = document.getElementById('stop-all');
  const foldGroups = document.getElementById('fold-groups');
  const savedFolds = vscode.getState();
  const folds = {
    group: new Map(savedFolds?.groups ?? []),
    card: new Map(savedFolds?.cards ?? []),
  };

  const saveFolds = () => vscode.setState({ groups: [...folds.group], cards: [...folds.card] });

  const phaseLabel = {
    idle: '未启动',
    starting: '启动中',
    running: '运行中',
    stopping: '停止中',
    failed: '异常退出',
    finished: '已完成',
  };

  const node = (tag, className, text) => {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };

  const action = (service, name, text, className = '') => {
    const button = node('button', ('button ' + className).trim(), text);
    button.type = 'button';
    button.dataset.action = name;
    button.dataset.id = service.id;
    button.dataset.focusKey = JSON.stringify([service.id, name]);
    button.setAttribute('aria-label', text + ' · ' + service.name);
    return button;
  };

  const moreActions = (service, items) => {
    if (!items.length) return;

    const details = node('details', 'more');
    if (items.every((item) => item.classList.contains('when-collapsed'))) {
      details.classList.add('when-collapsed');
    }
    const toggle = node('summary', 'button icon-button', '···');
    toggle.title = '更多操作';
    toggle.setAttribute('aria-label', '更多操作 · ' + service.name);
    toggle.dataset.focusKey = JSON.stringify([service.id, 'more']);
    const menu = node('div', 'more-panel');
    menu.append(...items);
    details.append(toggle, menu);
    return details;
  };

  // Everything starts folded; a choice made earlier in this webview wins.
  const disclosure = (kind, id) => {
    const details = node('details', kind === 'group' ? 'group' : 'card-disclosure');
    details.open = folds[kind].get(id) ?? false;
    details.dataset.foldKind = kind;
    details.dataset.foldId = id;
    return details;
  };

  const disclosureHeading = (kind, id, className) => {
    const heading = node('summary', 'disclosure ' + className);
    heading.dataset.focusKey = JSON.stringify([kind, id]);
    const chevron = node('span', 'chevron');
    chevron.setAttribute('aria-hidden', 'true');
    heading.append(chevron);
    return heading;
  };

  const renderCard = (service) => {
    const card = node('article', 'card');
    card.dataset.id = service.id;
    card.dataset.phase = service.phase;

    const has = (command) => service.commands.includes(command);
    const details = disclosure('card', service.id);
    const heading = disclosureHeading('card', service.id, 'card-heading');
    const title = node('span', 'service-name', service.name);
    title.title = service.directory;
    const status = node('span', 'service-status', phaseLabel[service.phase]);
    heading.append(title, status);
    details.append(heading);
    const body = node('div', 'card-details');

    const environment = service.environment ?? (service.remembered ? '上次 · ' + service.remembered : undefined);
    if (environment) {
      body.append(node('p', 'environment', environment));
    } else if (service.environmentCount > 1) {
      body.append(node('p', 'message', service.environmentCount + ' 个可选环境'));
    }

    if (service.address && has('copy')) {
      const address = node('div', 'endpoint');
      const value = node('code', 'endpoint-value', service.address);
      value.title = service.address;
      const copy = action(service, 'copy', '复制地址', 'icon-button copy');
      copy.textContent = '';
      copy.title = '复制地址';
      copy.append(node('span', 'icon icon-copy'));
      address.append(value, copy);
      body.append(address);
    } else if (service.phase === 'running') {
      body.append(node('p', 'message', '地址未识别'));
    }

    if (service.detail && (service.phase === 'failed' || service.phase === 'finished')) {
      const detail = node('p', service.phase === 'failed' ? 'failure' : 'message', service.detail);
      detail.title = service.detail;
      body.append(detail);
    }
    if (service.relativePath !== '.') body.append(node('p', 'service-path', service.relativePath));
    details.append(body);
    card.append(details);

    // Primary actions remain alongside the heading when the details are folded.
    const actions = node('div', 'card-actions');
    // A finished one-off script offers "run again" as its primary action, so
    // its log stays in the secondary menu instead of taking the main slot.
    const rerun = service.phase === 'finished';
    const logsInline = has('showTerminal') && !has('open') && service.phase !== 'idle' && !rerun;
    if (has('open')) {
      actions.append(action(service, 'open', '打开', 'primary'));
    } else if (logsInline) {
      actions.append(action(service, 'showTerminal', '查看日志', 'primary'));
    }
    if (has('start') && (service.phase === 'idle' || rerun)) {
      actions.append(action(service, 'start', rerun ? '重新运行' : '启动', 'primary'));
    }
    if (has('restart')) {
      actions.append(action(service, 'restart', service.phase === 'failed' ? '重试' : '重启',
        actions.childElementCount ? '' : 'primary'));
    }
    if (has('stop')) actions.append(action(service, 'stop', '停止', 'stop'));

    const secondary = [];
    if (has('switchEnvironment') && service.environmentCount > 1) {
      secondary.push(action(service, 'switchEnvironment', '选择环境并启动'));
    }
    if (has('showTerminal') && !logsInline) secondary.push(action(service, 'showTerminal', '查看日志'));
    if (has('copy')) secondary.push(action(service, 'copy', '复制地址', 'when-collapsed'));
    const extra = moreActions(service, secondary);
    if (extra) actions.append(extra);
    if (actions.childElementCount) card.append(actions);
    return card;
  };

  const updateGroupToggle = () => {
    const groups = [...main.querySelectorAll('.group')];
    const anyOpen = groups.some((group) => group.open);
    const label = anyOpen ? '折叠全部分组' : '展开全部分组';
    foldGroups.disabled = !groups.length;
    foldGroups.title = label;
    foldGroups.setAttribute('aria-label', label);
    foldGroups.classList.toggle('expand', !anyOpen);
  };

  const render = ({ groups, active, running, scanning, message }) => {
    const count = groups.reduce((total, group) => total + group.cards.length, 0);
    const summaryText = running ? running + ' 个脚本运行中' : count ? count + ' 个脚本' : '';
    if (summary.textContent !== summaryText) summary.textContent = summaryText;
    summary.classList.toggle('live', running > 0);
    refresh.disabled = scanning || Boolean(message);
    refresh.classList.toggle('refreshing', scanning);
    stopAll.disabled = !active;
    stopAll.title = active ? '停止当前窗口的全部脚本' : '没有需要停止的脚本';
    main.setAttribute('aria-busy', String(scanning));

    const focused = document.activeElement;
    const restoreFocus = document.hasFocus() && main.contains(focused) && focused instanceof HTMLElement;
    const focusKey = restoreFocus ? focused.dataset.focusKey : undefined;
    const focusedCard = restoreFocus ? focused.closest('.card')?.dataset.id : undefined;
    const focusedGroup = restoreFocus ? focused.closest('.group')?.dataset.foldId : undefined;
    const expandedCard = main.querySelector('.more[open]')?.closest('.card')?.dataset.id;

    if (!count) {
      const text = message ?? (scanning ? '正在发现脚本…' : '打开包含 dev 脚本的工作区，或在设置中指定启动脚本。');
      main.replaceChildren(node('p', 'empty', text));
      updateGroupToggle();
      return;
    }

    const sections = groups.map((group) => {
      const section = disclosure('group', group.id);
      const heading = disclosureHeading('group', group.id, 'group-heading');
      const name = node('span', 'group-name', group.name);
      name.title = group.name;
      const runningCount = group.cards.filter((card) => card.phase === 'running').length;
      const count = node('span', 'group-count', (runningCount ? runningCount + '/' : '') + group.cards.length);
      count.setAttribute('aria-label', runningCount + ' 个运行中，共 ' + group.cards.length + ' 个脚本');
      count.classList.toggle('live', runningCount > 0);
      heading.append(name, count);
      section.append(heading);
      for (const service of group.cards) {
        const card = renderCard(service);
        const menu = card.querySelector('.more');
        if (menu && expandedCard === service.id) menu.open = true;
        section.append(card);
      }
      return section;
    });
    main.replaceChildren(...sections);
    updateGroupToggle();

    if (restoreFocus) {
      const matching = focusKey && [...main.querySelectorAll('[data-focus-key]')]
        .find((item) => item.dataset.focusKey === focusKey && item.getClientRects().length);
      const card = [...main.querySelectorAll('.card')].find((item) => item.dataset.id === focusedCard);
      const group = [...main.querySelectorAll('.group')].find((item) => item.dataset.foldId === focusedGroup);
      (matching || card?.querySelector('.card-heading') || group?.querySelector('.group-heading'))
        ?.focus({ preventScroll: true });
    }
  };

  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const source = event.target;
    const button = source.closest('button[data-action]');
    for (const details of main.querySelectorAll('.more[open]')) {
      if (!details.contains(source) || button) {
        if (button && details.contains(button)) details.querySelector('summary').focus();
        details.open = false;
      }
    }
    if (source.closest('#fold-groups')) {
      const groups = [...main.querySelectorAll('.group')];
      const open = groups.every((group) => !group.open);
      for (const group of groups) {
        group.open = open;
        folds.group.set(group.dataset.foldId, open);
      }
      saveFolds();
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
      saveFolds();
      updateGroupToggle();
      return;
    }
    if (button && !button.disabled) {
      vscode.postMessage({ type: 'action', action: button.dataset.action, id: button.dataset.id });
    }
  });

  main.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !(event.target instanceof Element)) return;
    const details = event.target.closest('.more[open]');
    if (!details) return;
    details.open = false;
    details.querySelector('summary').focus();
    event.stopPropagation();
  });

  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'state') render(data);
  });
  vscode.postMessage({ type: 'ready' });
})();
