import type { WatchPartyState } from '../shared/types';
import { escapeHtml, SE_ICONS } from './uiTheme';

export interface WatchPartyViewState {
  party: WatchPartyState;
  defaultNickname: string;
  defaultHostOnly: boolean;
  joinDraftCode: string;
  copyFeedback: string;
  busy: boolean;
}

export interface WatchPartyViewCallbacks {
  onJoinDraftChanged: (code: string) => void;
  onCreateRoom: (nickname: string, hostOnlyControl: boolean) => void;
  onJoinRoom: (code: string, nickname: string) => void;
  onCopyCode: () => void;
  onCopyInviteLink: () => void;
  onToggleHostOnly: (hostOnly: boolean) => void;
  onOpenRemotePlayback: () => void;
  onLeaveRoom: () => void;
  onSendChat: (text: string) => void;
}

export function updateWatchPartyViewInPlace(
  container: HTMLElement,
  wp: WatchPartyState,
): boolean {
  const isActive = wp.status === 'connected' || wp.status === 'connecting';
  const activeContainer = container.querySelector<HTMLElement>('[data-wp-active-view]');
  if (!isActive || !activeContainer) return false;
  if (activeContainer.dataset.wpRoom !== (wp.roomCode || '')) return false;
  const remoteSig = wp.remotePlayback
    ? `${wp.remotePlayback.imdbId}:${wp.remotePlayback.videoId || ''}:${wp.remotePlayback.title || ''}`
    : '';
  if ((activeContainer.dataset.wpRemote || '') !== remoteSig) return false;

  const statusEl = container.querySelector<HTMLElement>('[data-wp-status-pill]');
  if (statusEl) {
    statusEl.className = `se-status ${wp.status === 'connected' ? 'ok' : 'warn'} se-tabular`;
    statusEl.textContent =
      wp.status === 'connected'
        ? `Connected${wp.latencyMs ? ` · ${wp.latencyMs}ms` : ''}`
        : 'Connecting...';
  }

  const membersCount = activeContainer.querySelector<HTMLElement>('[data-wp-members-count]');
  if (membersCount) membersCount.textContent = `Members (${wp.members.length})`;

  const membersList = activeContainer.querySelector<HTMLElement>('[data-wp-members-list]');
  if (membersList) {
    const membersSig = wp.members.map((m) => `${m.clientId}:${m.nickname}:${m.isHost ? 1 : 0}`).join('|');
    if (membersList.dataset.wpMembersSig !== membersSig) {
      membersList.dataset.wpMembersSig = membersSig;
      membersList.innerHTML = wp.members
        .map(
          (m) => `
            <div class="divider-row row">
              <span class="setting-label" style="min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(m.nickname)}">${escapeHtml(m.nickname)}${m.clientId === wp.clientId ? ' (You)' : ''}</span>
              <span class="se-status ${m.isHost ? 'ok' : 'muted'}" style="flex-shrink:0;">${m.isHost ? 'Host' : 'Guest'}</span>
            </div>
          `,
        )
        .join('');
    }
  }

  const chatScroll = activeContainer.querySelector<HTMLElement>('[data-wp-chat-scroll]');
  if (chatScroll) {
    const recent = wp.chat.slice(-40);
    const chatSig = recent.map((m) => m.id).join(',');
    if (chatScroll.dataset.wpChatSig !== chatSig) {
      const nearBottom =
        chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 48;
      chatScroll.dataset.wpChatSig = chatSig;
      chatScroll.innerHTML =
        recent.length === 0
          ? `<div class="empty">No messages yet. Say hello to start the conversation.</div>`
          : recent
              .map((m) =>
                m.system
                  ? `<div class="chat-msg sys">${escapeHtml(m.text)}</div>`
                  : `<div class="chat-msg"><strong>${escapeHtml(m.nickname)}</strong> ${escapeHtml(m.text)}</div>`,
              )
              .join('');
      if (nearBottom) {
        chatScroll.scrollTop = chatScroll.scrollHeight;
      }
    }
  }

  const hostToggle = activeContainer.querySelector<HTMLInputElement>('[data-wp-toggle-host-only]');
  if (hostToggle) hostToggle.checked = wp.hostOnlyControl;
  const hostHint = activeContainer.querySelector<HTMLElement>('[data-wp-policy-hint]');
  if (hostHint) {
    hostHint.textContent = wp.isHost
      ? wp.hostOnlyControl
        ? 'Only Host controls playback'
        : 'Shared control: anyone can pause or seek'
      : wp.hostOnlyControl
        ? 'Host-only control is active.'
        : 'Shared control is active.';
  }

  return true;
}

export function renderWatchPartyView(
  container: HTMLElement,
  state: WatchPartyViewState,
  callbacks: WatchPartyViewCallbacks,
): void {
  const wp = state.party;
  const isActive = wp.status === 'connected' || wp.status === 'connecting';

  if (!isActive) {
    container.innerHTML = `
      <div class="page-shell">
        <header class="page-head">
          <div class="page-head-main">
            <h2 class="page-title">Watch Party</h2>
            <div class="page-meta">End-to-end encrypted · Frame-exact sync · Stream links stay private</div>
          </div>
        </header>

        ${wp.error ? `<div class="notice" style="margin-bottom:20px;">${escapeHtml(wp.error)}</div>` : ''}

        <div class="wp-two-col">
          <div class="st-group">
            <div class="st-group-head">
              <h3 class="st-group-title">Start a Watch Party</h3>
              <span class="se-status ok">Host</span>
            </div>
            <section class="section wp-card">
              <p class="section-meta" style="margin:0 0 18px;">
                Create a private room with a 6-character code and shareable invite link. Everyone watches with their own addons while play, pause, seek, and episodes stay tightly synchronized.
              </p>
              <div style="display:flex; flex-direction:column; gap:14px; margin-bottom:18px;">
                <label class="wp-field">
                  <span class="setting-label">Display Name</span>
                  <input class="input" type="text" placeholder="Your display name" value="${escapeHtml(state.defaultNickname)}" data-wp-nick />
                </label>
                <div class="setting-row" style="padding:10px 0 4px;">
                  <div>
                    <div class="setting-label">Host-Only Control</div>
                    <div class="setting-hint">Restrict pause and seek to the host (can be toggled live)</div>
                  </div>
                  <label class="switch">
                    <input type="checkbox" data-wp-host-only ${state.defaultHostOnly ? 'checked' : ''} />
                    <span class="slider"></span>
                  </label>
                </div>
              </div>
              <button class="btn primary" style="width:100%;" type="button" data-wp-create ${state.busy ? 'disabled' : ''}>
                ${SE_ICONS.users} ${state.busy ? 'Creating room...' : 'Start Watch Party'}
              </button>
            </section>
          </div>

          <div class="st-group">
            <div class="st-group-head">
              <h3 class="st-group-title">Join an Existing Room</h3>
              <span class="se-status muted">Guest</span>
            </div>
            <section class="section wp-card">
              <p class="section-meta" style="margin:0 0 18px;">
                Paste a 6-character room code or <code>stremio-enhanced://party/...</code> invite link from your friend to jump straight into their stream.
              </p>
              <div style="display:flex; flex-direction:column; gap:14px;">
                <input
                  class="input se-mono"
                  type="text"
                  placeholder="Room code (e.g. K7M-4NP) or invite link"
                  value="${escapeHtml(state.joinDraftCode)}"
                  data-wp-join-code
                  aria-label="Room code or invite link"
                />
                <button class="btn primary" style="width:100%;" type="button" data-wp-join ${state.busy ? 'disabled' : ''}>
                  ${state.busy ? 'Joining...' : 'Join Watch Party'}
                </button>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;

    const nickInput = container.querySelector<HTMLInputElement>('[data-wp-nick]');
    const hostOnlyInput = container.querySelector<HTMLInputElement>('[data-wp-host-only]');
    const codeInput = container.querySelector<HTMLInputElement>('[data-wp-join-code]');
    codeInput?.addEventListener('input', () => {
      callbacks.onJoinDraftChanged(codeInput.value);
    });
    codeInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const code = codeInput.value.trim();
        if (code) {
          callbacks.onJoinRoom(code, nickInput?.value.trim() || state.defaultNickname);
        }
      }
    });

    container.querySelector('[data-wp-create]')?.addEventListener('click', () => {
      callbacks.onCreateRoom(
        nickInput?.value.trim() || state.defaultNickname,
        hostOnlyInput?.checked ?? true,
      );
    });
    container.querySelector('[data-wp-join]')?.addEventListener('click', () => {
      const code = codeInput?.value.trim() || '';
      if (!code) return;
      callbacks.onJoinRoom(code, nickInput?.value.trim() || state.defaultNickname);
    });
    return;
  }

  const membersHtml = wp.members
    .map(
      (m) => `
        <div class="divider-row row">
          <span class="setting-label" style="min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(m.nickname)}">${escapeHtml(m.nickname)}${m.clientId === wp.clientId ? ' (You)' : ''}</span>
          <span class="se-status ${m.isHost ? 'ok' : 'muted'}" style="flex-shrink:0;">${m.isHost ? 'Host' : 'Guest'}</span>
        </div>
      `,
    )
    .join('');

  const chatHtml =
    wp.chat.length === 0
      ? `<div class="empty">No messages yet. Say hello to start the conversation.</div>`
      : wp.chat
          .slice(-40)
          .map((m) =>
            m.system
              ? `<div class="chat-msg sys">${escapeHtml(m.text)}</div>`
              : `<div class="chat-msg"><strong>${escapeHtml(m.nickname)}</strong> ${escapeHtml(m.text)}</div>`,
          )
          .join('');

  const remoteSig = wp.remotePlayback
    ? `${wp.remotePlayback.imdbId}:${wp.remotePlayback.videoId || ''}:${wp.remotePlayback.title || ''}`
    : '';

  container.innerHTML = `
    <div class="page-shell">
      <header class="page-head">
        <div class="page-head-main">
          <h2 class="page-title">Watch Party</h2>
          <div class="page-meta">
            <span class="se-status ${wp.status === 'connected' ? 'ok' : 'warn'} se-tabular" data-wp-status-pill>
              ${wp.status === 'connected' ? `Connected${wp.latencyMs ? ` · ${wp.latencyMs}ms` : ''}` : 'Connecting...'}
            </span>
          </div>
        </div>
        <button class="btn danger" type="button" data-wp-leave ${state.busy ? 'disabled' : ''}>Leave Party</button>
      </header>

      <div class="wp-two-col" data-wp-active-view data-wp-room="${escapeHtml(wp.roomCode || '')}" data-wp-remote="${escapeHtml(remoteSig)}">
        <div style="display:flex; flex-direction:column; gap:22px; min-width:0;">
          <div class="st-group">
            <div class="st-group-head">
              <h3 class="st-group-title">Active Room</h3>
              <span class="se-status muted">${wp.isHost ? 'Host' : 'Guest'}</span>
            </div>
            <section class="section">
              <div class="room-code">${escapeHtml(wp.roomCode || '')}</div>
              <div style="text-align:center; font-size:12px; color:var(--se-ok-text); min-height:18px; margin-bottom:12px;" data-wp-copy-feedback>${escapeHtml(state.copyFeedback)}</div>
              <div class="row" style="margin-bottom:14px;">
                <button class="btn primary" style="flex:1; min-width:0;" type="button" data-wp-copy-code>${SE_ICONS.copy} <span class="btn-truncate">Copy Code</span></button>
                <button class="btn" style="flex:1; min-width:0;" type="button" data-wp-copy-link><span class="btn-truncate">Copy Invite Link</span></button>
              </div>
              ${
                wp.isHost
                  ? `<div class="setting-row">
                      <div>
                        <div class="setting-label">Host-Only Control</div>
                        <div class="setting-hint" data-wp-policy-hint>${wp.hostOnlyControl ? 'Only Host controls playback' : 'Shared control: anyone can pause or seek'}</div>
                      </div>
                      <label class="switch">
                        <input type="checkbox" data-wp-toggle-host-only ${wp.hostOnlyControl ? 'checked' : ''} />
                        <span class="slider"></span>
                      </label>
                    </div>`
                  : `<div class="section-meta" style="margin-bottom:8px;" data-wp-policy-hint>${wp.hostOnlyControl ? 'Host-only control is active.' : 'Shared control is active.'}</div>`
              }
              ${
                wp.remotePlayback
                  ? `<button class="btn primary" style="width:100%; margin-top:12px;" type="button" data-wp-open-remote title="${escapeHtml(wp.remotePlayback.title || wp.remotePlayback.imdbId)}">
                      ${SE_ICONS.play} <span class="btn-truncate">Watch With Party (${escapeHtml(wp.remotePlayback.title || wp.remotePlayback.imdbId)})</span>
                    </button>`
                  : ''
              }
            </section>
          </div>

          <div class="st-group">
            <div class="st-group-head">
              <h3 class="st-group-title" data-wp-members-count>Members (${wp.members.length})</h3>
            </div>
            <section class="section">
              <div class="divider-list" data-wp-members-list>${membersHtml}</div>
            </section>
          </div>
        </div>

        <div class="st-group">
          <div class="st-group-head">
            <h3 class="st-group-title">Encrypted Chat</h3>
            <span class="section-meta">AES-256-GCM</span>
          </div>
          <section class="section wp-chat-panel">
            <div class="chat-scroll wp-chat-scroll-tall" data-wp-chat-scroll>${chatHtml}</div>
            <form style="display:flex; gap:10px;" data-wp-chat-form>
              <input class="input" type="text" placeholder="Write a message..." maxlength="240" data-wp-chat-input aria-label="Party chat message" />
              <button class="btn primary" type="submit">Send</button>
            </form>
          </section>
        </div>
      </div>
    </div>
  `;

  container.querySelector('[data-wp-copy-code]')?.addEventListener('click', () => {
    callbacks.onCopyCode();
  });
  container.querySelector('[data-wp-copy-link]')?.addEventListener('click', () => {
    callbacks.onCopyInviteLink();
  });
  container
    .querySelector<HTMLInputElement>('[data-wp-toggle-host-only]')
    ?.addEventListener('change', (e) => {
      callbacks.onToggleHostOnly((e.currentTarget as HTMLInputElement).checked);
    });
  container.querySelector('[data-wp-open-remote]')?.addEventListener('click', () => {
    callbacks.onOpenRemotePlayback();
  });
  container.querySelector('[data-wp-leave]')?.addEventListener('click', () => {
    callbacks.onLeaveRoom();
  });
  container.querySelector<HTMLFormElement>('[data-wp-chat-form]')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = container.querySelector<HTMLInputElement>('[data-wp-chat-input]');
    const text = input?.value.trim() ?? '';
    if (!text) return;
    if (input) input.value = '';
    callbacks.onSendChat(text);
  });

  const scrollEl = container.querySelector<HTMLElement>('[data-wp-chat-scroll]');
  if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
}
