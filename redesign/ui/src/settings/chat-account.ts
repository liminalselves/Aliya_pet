import { platform, shellAction } from '../platform';
import { MSK_TOKEN_KEY, MSK_USER_KEY, mskSessionKey } from '../chat/msk/config';
import { MskClient, type MskSession } from '../chat/msk/client';
import { mountAgentControls, type AgentControlHandle } from '../chat/msk/control-drawer';
import { showToast } from '../toast';
import {
  createCard,
  createWideAction,
  createLabeledRow,
  createActionButton,
  armTwoStepButton,
} from './ui';

type SavedSessionMeta = {
  id?: string;
  name?: string;
  characterId?: string;
  characterName?: string;
};

export interface ChatAccountHandle {
  agentControls: AgentControlHandle;
  onTabEnter(): void;
}

/** 聊天页「账号与会话」卡片：Misskey 授权状态、会话切换/新建/重命名与高级配置。 */
export function mountChatAccountCard(
  group: HTMLElement,
  isChatTabActive: () => boolean
): ChatAccountHandle {
  const accountCard = createCard(group, {
    title: '账号与会话',
    desc: '连接状态、当前会话与高级配置',
    badge: { text: '未连接', tone: 'neutral' },
  });

  const statusRow = createLabeledRow(accountCard.body, 'Misskey 连接', '');
  const logoutBtn = createActionButton('退出登录');
  statusRow.row.appendChild(logoutBtn);

  const sessionRow = createLabeledRow(accountCard.body, '当前会话', '', 'session-row');
  const sessionControls = document.createElement('div');
  sessionControls.className = 'session-controls';
  sessionControls.hidden = true;
  const sessionSelect = document.createElement('select');
  sessionSelect.className = 'session-select';
  sessionSelect.setAttribute('aria-label', '选择当前会话');
  const renameSessionBtn = createActionButton('重命名');
  const refreshSessionsBtn = createActionButton('刷新');
  const createSessionBtn = createActionButton('新建会话');
  sessionControls.append(sessionSelect, renameSessionBtn, refreshSessionsBtn, createSessionBtn);

  const renameRow = document.createElement('form');
  renameRow.className = 'session-rename-row';
  renameRow.hidden = true;
  const renameInput = document.createElement('input');
  renameInput.type = 'text';
  renameInput.className = 'session-rename-input';
  renameInput.maxLength = 80;
  renameInput.placeholder = '输入新的会话名称';
  renameInput.setAttribute('aria-label', '新的会话名称');
  const renameSaveBtn = createActionButton('保存');
  renameSaveBtn.type = 'submit';
  const renameCancelBtn = createActionButton('取消');
  renameRow.append(renameInput, renameSaveBtn, renameCancelBtn);

  sessionRow.row.append(sessionControls, renameRow);

  let cachedSessionKey = '';
  let sessionList: MskSession[] = [];
  let loadingSessions = false;
  let creatingSession = false;
  let renamingSession = false;
  let renameOpen = false;
  let renameTargetId = '';
  let sessionFetchError = false;
  let sessionFetchAbort: AbortController | null = null;
  let sessionFetchEpoch = 0;
  let lastSessionFetchAt = 0;
  let agentControls!: AgentControlHandle;

  const readAuthAndSession = (): {
    token: string;
    user: { id?: string; username?: string; name?: string } | null;
    saved: SavedSessionMeta | null;
  } => {
    let token = '';
    let user: { id?: string; username?: string; name?: string } | null = null;
    let saved: SavedSessionMeta | null = null;
    try {
      token = localStorage.getItem(MSK_TOKEN_KEY) ?? '';
      user = JSON.parse(localStorage.getItem(MSK_USER_KEY) ?? 'null');
      if (user?.id) {
        saved = JSON.parse(
          localStorage.getItem(mskSessionKey(user.id)) ?? 'null'
        ) as SavedSessionMeta | null;
      }
    } catch {
      // 存储不可用时按未连接显示
    }
    return { token, user, saved };
  };

  const persistSelectedSession = (userId: string, session: MskSession): string => {
    const displayName = session.name || session.characterName || 'Aliya';
    try {
      localStorage.setItem(
        mskSessionKey(userId),
        JSON.stringify({
          id: session.id,
          name: displayName,
          characterId: session.characterId,
          characterName: session.characterName || 'Aliya',
        })
      );
    } catch {
      // 存储受限时保留内存状态
    }
    return displayName;
  };

  const closeRenameRow = () => {
    renameOpen = false;
    renameTargetId = '';
    renameRow.hidden = true;
    renameInput.value = '';
  };

  const resetSessionCache = (nextKey = '') => {
    sessionFetchAbort?.abort();
    sessionFetchAbort = null;
    sessionFetchEpoch++;
    cachedSessionKey = nextKey;
    sessionList = [];
    loadingSessions = false;
    sessionFetchError = false;
    lastSessionFetchAt = 0;
    closeRenameRow();
  };

  const renderSessionSelect = (saved: SavedSessionMeta | null, connected: boolean) => {
    sessionSelect.replaceChildren();
    if (!connected) {
      sessionSelect.disabled = true;
      return;
    }
    const sorted = [...sessionList].sort((a, b) =>
      (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '')
    );
    const savedId = typeof saved?.id === 'string' ? saved.id : '';
    const hasSavedInList = Boolean(savedId && sorted.some((s) => s.id === savedId));

    const addOption = (value: string, text: string, placeholder = false) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = text;
      if (placeholder) {
        opt.disabled = true;
        opt.selected = true;
      }
      sessionSelect.appendChild(opt);
    };

    if (!sorted.length) {
      if (savedId) {
        addOption(savedId, saved?.name || 'Aliya');
        sessionSelect.value = savedId;
        sessionSelect.disabled = creatingSession || renamingSession;
      } else {
        const msg = loadingSessions
          ? '正在读取会话…'
          : sessionFetchError
            ? '读取失败，请点刷新'
            : '暂无会话（可点击新建）';
        addOption('', msg, true);
        sessionSelect.disabled = true;
      }
      return;
    }

    if (!hasSavedInList) {
      addOption(
        '',
        savedId ? `${saved?.name || '原会话'}（已失效，请重选）` : '请选择会话…',
        true
      );
    }
    for (const s of sorted) {
      const title = s.name || s.characterName || 'Aliya';
      addOption(s.id, s.hasUnread ? `${title} · 未读` : title);
    }
    if (hasSavedInList) sessionSelect.value = savedId;
    sessionSelect.disabled = creatingSession || renamingSession;
  };

  const refreshChatInfo = () => {
    const { token, user, saved } = readAuthAndSession();
    const name = user?.name || user?.username || '';
    const connected = Boolean(token && user?.id && name);
    const key = connected ? `${token}:${user!.id}` : '';
    if (key !== cachedSessionKey) resetSessionCache(key);

    const activeId = typeof saved?.id === 'string' ? saved.id : '';
    const canRename = connected && Boolean(activeId) && !creatingSession && !renamingSession;
    if (renameOpen && (!connected || !activeId || (renameTargetId && renameTargetId !== activeId))) {
      closeRenameRow();
    }

    statusRow.sub.textContent = connected ? `已连接：${name}` : '未连接（在聊天窗口中授权）';
    logoutBtn.hidden = !token;
    accountCard.setBadge(connected ? '已连接' : '未连接', connected ? 'success' : 'neutral');
    sessionControls.hidden = !connected;
    renameSessionBtn.disabled = !canRename;
    refreshSessionsBtn.disabled = !connected || loadingSessions || creatingSession || renamingSession;
    createSessionBtn.disabled = !connected || creatingSession || renamingSession;
    renameInput.disabled = renamingSession;
    renameSaveBtn.disabled = renamingSession;
    renameCancelBtn.disabled = renamingSession;

    const sessionName = typeof saved?.name === 'string' ? saved.name : '';
    if (!connected) {
      sessionRow.sub.textContent = token ? '用户信息缺失，请重新授权' : '—';
    } else if (loadingSessions && !sessionList.length) {
      sessionRow.sub.textContent = sessionName ? `${sessionName}（同步列表中…）` : '正在读取会话…';
    } else if (sessionFetchError && !sessionList.length) {
      sessionRow.sub.textContent = sessionName
        ? `${sessionName}（列表读取失败，可点刷新）`
        : '列表读取失败，请点击刷新';
    } else {
      sessionRow.sub.textContent = sessionName || '未选择';
    }
    renderSessionSelect(saved, connected);
    agentControls?.sync();
  };

  const fetchSessions = async (force = false) => {
    const { token, user } = readAuthAndSession();
    const userId = user?.id;
    const name = user?.name || user?.username || '';
    if (!token || !userId || !name) return;
    const key = `${token}:${userId}`;
    if (
      !force &&
      key === cachedSessionKey &&
      (loadingSessions || (lastSessionFetchAt > 0 && Date.now() - lastSessionFetchAt < 15_000))
    ) {
      return;
    }
    sessionFetchAbort?.abort();
    const controller = new AbortController();
    sessionFetchAbort = controller;
    const epoch = ++sessionFetchEpoch;
    cachedSessionKey = key;
    loadingSessions = true;
    sessionFetchError = false;
    refreshChatInfo();
    try {
      const list = await new MskClient(token).listAliyaSessions(controller.signal);
      if (epoch !== sessionFetchEpoch || controller.signal.aborted) return;
      sessionList = list;
      lastSessionFetchAt = Date.now();
      sessionFetchError = false;
    } catch (e) {
      if (epoch !== sessionFetchEpoch || controller.signal.aborted) return;
      sessionFetchError = true;
      if (force) {
        showToast(e instanceof Error && e.message ? e.message : '读取会话列表失败', {
          kind: 'error',
        });
      }
    } finally {
      if (epoch === sessionFetchEpoch) {
        loadingSessions = false;
        if (sessionFetchAbort === controller) sessionFetchAbort = null;
        refreshChatInfo();
      }
    }
  };

  sessionSelect.addEventListener('change', () => {
    const id = sessionSelect.value;
    const { user } = readAuthAndSession();
    const chosen = sessionList.find((s) => s.id === id);
    if (!chosen || !user?.id) return;
    closeRenameRow();
    const displayName = persistSelectedSession(user.id, chosen);
    refreshChatInfo();
    showToast(`已切换会话：${displayName}`, { kind: 'success' });
  });

  renameSessionBtn.addEventListener('click', () => {
    if (renamingSession || creatingSession) return;
    const { saved } = readAuthAndSession();
    const targetId = typeof saved?.id === 'string' ? saved.id : '';
    if (!targetId) return;
    if (renameOpen) {
      closeRenameRow();
      return;
    }
    const existing = sessionList.find((s) => s.id === targetId);
    const currentName = existing?.name || saved?.name || existing?.characterName || 'Aliya';
    renameOpen = true;
    renameTargetId = targetId;
    renameRow.hidden = false;
    renameInput.value = currentName;
    renameInput.focus();
    renameInput.select();
  });

  renameCancelBtn.addEventListener('click', () => {
    if (!renamingSession) closeRenameRow();
  });

  renameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      if (!renamingSession) closeRenameRow();
    }
  });

  renameRow.addEventListener('submit', (e) => {
    e.preventDefault();
    if (renamingSession) return;
    const { token, user, saved } = readAuthAndSession();
    const targetId = renameTargetId || (typeof saved?.id === 'string' ? saved.id : '');
    if (!token || !user?.id || !targetId) return;
    const trimmed = renameInput.value.trim();
    if (!trimmed) {
      renameInput.focus();
      showToast('请输入会话名称。', { kind: 'error' });
      return;
    }
    const existing = sessionList.find((s) => s.id === targetId);
    const currentName = existing?.name || saved?.name || '';
    if (trimmed === currentName) {
      closeRenameRow();
      return;
    }
    renamingSession = true;
    renameSaveBtn.textContent = '保存中…';
    refreshChatInfo();
    void new MskClient(token)
      .renameSession(targetId, trimmed)
      .then((updatedName) => {
        const latest = readAuthAndSession();
        if (latest.token !== token || latest.user?.id !== user.id) return;
        const idx = sessionList.findIndex((s) => s.id === targetId);
        const updatedSession: MskSession =
          idx >= 0
            ? { ...sessionList[idx], name: updatedName }
            : {
                id: targetId,
                name: updatedName,
                characterId: typeof saved?.characterId === 'string' ? saved.characterId : '',
                characterName: typeof saved?.characterName === 'string' ? saved.characterName : 'Aliya',
              };
        if (idx >= 0) sessionList[idx] = updatedSession;
        if (latest.saved?.id === targetId) persistSelectedSession(user.id, updatedSession);
        closeRenameRow();
        showToast(`已重命名为：${updatedName}`, { kind: 'success' });
      })
      .catch((err) => {
        showToast(err instanceof Error && err.message ? err.message : '重命名会话失败', {
          kind: 'error',
        });
      })
      .finally(() => {
        renamingSession = false;
        renameSaveBtn.textContent = '保存';
        refreshChatInfo();
      });
  });

  refreshSessionsBtn.addEventListener('click', () => void fetchSessions(true));

  createSessionBtn.addEventListener('click', () => {
    const { token, user } = readAuthAndSession();
    if (!token || !user?.id || creatingSession) return;
    creatingSession = true;
    createSessionBtn.textContent = '创建中…';
    refreshChatInfo();
    void new MskClient(token)
      .createSession()
      .then((created) => {
        const latest = readAuthAndSession();
        if (latest.token !== token || latest.user?.id !== user.id) return;
        sessionList = [created, ...sessionList.filter((s) => s.id !== created.id)];
        cachedSessionKey = `${token}:${user.id}`;
        lastSessionFetchAt = Date.now();
        sessionFetchError = false;
        const displayName = persistSelectedSession(user.id, created);
        showToast(`已新建并切换到会话：${displayName}`, { kind: 'success' });
      })
      .catch((e) => {
        showToast(e instanceof Error && e.message ? e.message : '新建会话失败', { kind: 'error' });
      })
      .finally(() => {
        creatingSession = false;
        createSessionBtn.textContent = '新建会话';
        refreshChatInfo();
      });
  });

  armTwoStepButton(logoutBtn, '再点一次确认', () => {
    resetSessionCache();
    try {
      localStorage.removeItem(MSK_TOKEN_KEY);
      localStorage.removeItem(MSK_USER_KEY);
    } catch {
      // 存储不可用时本就没有持久登录
    }
    agentControls.close();
    refreshChatInfo();
    showToast('已退出登录。', { kind: 'success' });
  });

  const syncOnWindowActive = () => {
    refreshChatInfo();
    if (isChatTabActive()) void fetchSessions(false);
  };
  window.addEventListener('focus', syncOnWindowActive);
  window.addEventListener('storage', syncOnWindowActive);

  const openRecords = async () => {
    if (platform === 'tauri') {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('show_records');
    } else if (platform === 'android') {
      shellAction('open-records');
    } else {
      window.location.assign('/chat.html');
    }
  };
  if (platform === 'android') {
    createWideAction(accountCard.body, '打开聊天', () => shellAction('open-chat'));
  }
  agentControls = mountAgentControls(accountCard.body, openRecords, refreshChatInfo);
  refreshChatInfo();

  return {
    agentControls,
    onTabEnter() {
      refreshChatInfo();
      if (!document.hidden) agentControls?.warm();
      void fetchSessions(false);
    },
  };
}
