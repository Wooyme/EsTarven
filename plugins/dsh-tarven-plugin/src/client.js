window.__ModuleLoader__.load({
  id: 'dsh-tarven-plugin',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var React = require('react');
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useRef = React.useRef;

    var Primitives = {};
    try {
      Primitives = require('@deepseek-ai/dsh-client-ui-primitives') || {};
    } catch (e) {
      Primitives = {};
    }

    var Modal = Primitives.Modal;
    var Button = Primitives.Button;
    var Toast = Primitives.Toast;
    var IconSparkleRegular = Primitives.IconSparkleRegular;
    var IconUserOutlineRegular = Primitives.IconUserOutlineRegular;
    var IconGlobeOutlineRegular = Primitives.IconGlobeOutlineRegular;
    var IconLikeOutlineRegular = Primitives.IconLikeOutlineRegular;
    var IconChevronRightOutlineRegular = Primitives.IconChevronRightOutlineRegular;
    var IconClockOutlineRegular = Primitives.IconClockOutlineRegular;
    var IconListPenOutlineRegular = Primitives.IconListPenOutlineRegular;

    var remoteRef = null;
    var requestedCharacterId = null;
    var routeMethods = {"/archives/source":"archivesSource","/games/list": "gamesList","/feedback": "feedback", "/entities/upsert": "entitiesUpsert", "/preference-correction": "preferenceCorrection", "/games/co-create/start": "gamesCoCreateStart", "/games/co-create/draft": "gamesCoCreateDraft", "/state": "state", "/bind": "bind", "/games/confirm-co-creation": "gamesConfirmCoCreation", "/chapters/create": "chaptersCreate", "/chapters/confirm": "chaptersConfirm", "/chapters/cancel": "chaptersCancel", "/session/edit": "sessionEdit", "/chapters/end": "chaptersEnd", "/archives/edit": "archivesEdit", "/workspace/state": "workspaceState", "/workspace/games": "workspaceGames", "/consultations/state": "consultationsState", "/consultations/decide": "consultationsDecide", "/player-character/update": "playerCharacterUpdate"};
    function remoteCall(endpoint, body) {
      return Promise.resolve().then(function () {
        return remoteRef.tarven[routeMethods[endpoint]](JSON.parse(JSON.stringify(body || {})));
      }).then(function (result) {
        if (!result.ok) throw new Error(result.error && result.error.message || '操作失败');
        return result.value;
      });
    }
    var latestInputActions = null;
    var inputActionsBySession = {};
    var sessionGameMap = {};
    var currentDshSessionId = null;
    var currentDshSessionIsBlank = false;
    var isStartingNewStory = false;
    var uiConversationRef = null;
    var layoutRef = null;
    var sessionsRef = null;
    var workspacesRef = null;
    var uiWorkspaceRef = null;
    var activatedSessions = {};

    var STYLE_ID = 'dsh-tarven-native-styles';
    function ensureStylesInjected() {
      if (document.getElementById(STYLE_ID)) return;
      var style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = [
        '/* Hide chat composer when viewing full-page peer tabs (设定集 / 故事脉络 / 阅读偏好) */',
        '[data-conversation-scroll]:has(.tv-peer-tab-view) [data-composer-seat] {',
        '  display: none !important;',
        '}',
        '.tv-peer-tab-view {',
        '  width: 100%;',
        '  max-width: 960px;',
        '  margin: 0 auto;',
        '  padding: 20px 28px 56px 28px;',
        '  box-sizing: border-box;',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 16px;',
        '  color: var(--dsw-alias-label-primary);',
        '  font-size: var(--dsw-font-size-body-md, 14px);',
        '  line-height: var(--dsw-line-height-body-md, 1.65);',
        '}',
        '.tv-peer-header {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 12px;',
        '  flex-wrap: wrap;',
        '  padding-bottom: 12px;',
        '  border-bottom: .5px solid var(--dsw-alias-border-l1);',
        '}',
        '.tv-peer-title-group {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 2px;',
        '}',
        '.tv-peer-title {',
        '  font-size: var(--dsw-font-size-title-sm, 15px);',
        '  font-weight: var(--dsw-font-weight-semibold, 600);',
        '  color: var(--dsw-alias-label-primary);',
        '}',
        '.tv-peer-sub {',
        '  font-size: var(--dsw-font-size-body-xs, 12px);',
        '  color: var(--dsw-alias-label-secondary);',
        '}',
        '.tv-codex-grid {',
        '  display: grid;',
        '  grid-template-columns: 280px minmax(0, 1fr);',
        '  gap: 16px;',
        '  align-items: start;',
        '}',
        '@media (max-width: 760px) {',
        '  .tv-codex-grid {',
        '    grid-template-columns: 1fr;',
        '  }',
        '}',
        '.tv-codex-sidebar {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 8px;',
        '}',
        '.tv-codex-detail {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 14px;',
        '  min-width: 0;',
        '}',
        '.tv-longtext-box {',
        '  padding: 16px 20px;',
        '  border: .5px solid var(--dsw-alias-border-l1);',
        '  border-radius: var(--dsw-radius-lg, 12px);',
        '  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));',
        '  color: var(--dsw-alias-label-primary);',
        '  line-height: 1.75;',
        '}',
        '.tv-pref-box {',
        '  padding: 14px 18px;',
        '  border: .5px solid var(--dsw-alias-border-l1);',
        '  border-radius: var(--dsw-radius-lg, 12px);',
        '  background: var(--dsw-alias-bg-layer-1);',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 10px;',
        '}',
        '.tv-dock-wrap {',
        '  width: 100%;',
        '  max-width: 780px;',
        '  margin: 0 auto 8px auto;',
        '  box-sizing: border-box;',
        '}',
        '.tv-dock-bar {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 8px;',
        '  min-height: 36px;',
        '  padding: 4px 8px 4px 12px;',
        '  border-radius: var(--dsw-radius-md, 10px);',
        '  background: var(--dsw-specific-menu, var(--dsw-alias-bg-elevated, rgba(255,255,255,0.92)));',
        '  box-shadow: var(--dsw-elevation-panel, 0 1px 3px rgba(0,0,0,0.08));',
        '  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(12px));',
        '  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter, blur(12px));',
        '  color: var(--dsw-alias-label-primary);',
        '  font-size: var(--dsw-font-size-body-sm, 13px);',
        '}',
        '.tv-dock-left {',
        '  display: flex;',
        '  align-items: center;',
        '  gap: 8px;',
        '  min-width: 0;',
        '  flex: 1;',
        '}',
        '.tv-dock-icon {',
        '  display: inline-flex;',
        '  align-items: center;',
        '  justify-content: center;',
        '  width: 16px;',
        '  height: 16px;',
        '  color: var(--dsw-alias-label-secondary);',
        '  flex-shrink: 0;',
        '}',
        '.tv-dock-title {',
        '  font-size: var(--dsw-font-size-label-md, 13px);',
        '  font-weight: var(--dsw-font-weight-medium, 500);',
        '  color: var(--dsw-alias-label-primary);',
        '  white-space: nowrap;',
        '  overflow: hidden;',
        '  text-overflow: ellipsis;',
        '}',
        '.tv-dock-meta {',
        '  font-size: var(--dsw-font-size-body-xs, 12px);',
        '  color: var(--dsw-alias-label-tertiary);',
        '  white-space: nowrap;',
        '}',
        '.tv-dock-select {',
        '  appearance: none;',
        '  background: transparent;',
        '  border: none;',
        '  color: var(--dsw-alias-label-primary);',
        '  font-size: var(--dsw-font-size-label-md, 13px);',
        '  font-weight: var(--dsw-font-weight-medium, 500);',
        '  padding: 2px 4px;',
        '  border-radius: var(--dsw-radius-xs, 6px);',
        '  cursor: pointer;',
        '  outline: none;',
        '}',
        '.tv-dock-select:hover {',
        '  background: var(--dsw-alias-interactive-bg-hover);',
        '}',
        '.tv-dock-actions {',
        '  display: flex;',
        '  align-items: center;',
        '  gap: 4px;',
        '  flex-shrink: 0;',
        '}',
        '.tv-dock-btn {',
        '  display: inline-flex;',
        '  align-items: center;',
        '  gap: 5px;',
        '  height: 28px;',
        '  flex-shrink: 0;',
        '  white-space: nowrap;',
        '  padding: 0 8px;',
        '  border: none;',
        '  border-radius: var(--dsw-radius-sm, 8px);',
        '  background: transparent;',
        '  color: var(--dsw-alias-label-secondary);',
        '  font-size: var(--dsw-font-size-label-sm, 12px);',
        '  font-weight: var(--dsw-font-weight-medium, 500);',
        '  cursor: pointer;',
        '  transition: background-color .14s ease, color .14s ease;',
        '  white-space: nowrap;',
        '}',
        '.tv-dock-btn:hover {',
        '  background: var(--dsw-alias-interactive-bg-hover);',
        '  color: var(--dsw-alias-label-primary);',
        '}',
        '.tv-dock-btn-primary {',
        '  background: var(--dsw-alias-button-secondary-fill, var(--dsw-alias-bg-layer-2));',
        '  color: var(--dsw-alias-label-primary);',
        '}',
        '.tv-dock-error { margin: 6px 8px; color: var(--dsw-alias-label-secondary); font-size: var(--dsw-font-size-body-sm, 13px); }',
        '.tv-msg-actions {',
        '  display: inline-flex;',
        '  align-items: center;',
        '  gap: 2px;',
        '  margin-left: 2px;',
        '  min-width: 0;',
        '}',
        '.tv-msg-btn {',
        '  display: inline-flex;',
        '  align-items: center;',
        '  gap: 4px;',
        '  height: 28px;',
        '  flex-shrink: 0;',
        '  white-space: nowrap;',
        '  padding: 0 8px;',
        '  border: none;',
        '  border-radius: var(--dsw-radius-sm, 8px);',
        '  background: transparent;',
        '  color: var(--dsw-alias-label-tertiary);',
        '  font-size: var(--dsw-font-size-body-xs, 12px);',
        '  cursor: pointer;',
        '  transition: background-color .14s ease, color .14s ease;',
        '}',
        '.tv-msg-btn:disabled { opacity: .4; cursor: default; }',
        '.tv-msg-btn:focus-visible { outline: 2px solid var(--dsw-alias-border-focus); outline-offset: 2px; }',
        '.tv-msg-btn:not(:disabled):hover {',
        '  background: var(--dsw-alias-interactive-bg-hover);',
        '  color: var(--dsw-alias-label-primary);',
        '}',
        '.tv-modal-body {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 10px;',
        '  color: var(--dsw-alias-label-primary);',
        '  font-size: var(--dsw-font-size-body-md, 14px);',
        '  line-height: var(--dsw-line-height-body-md, 1.55);',
        '}',
        '.tv-tabs {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 8px;',
        '  border-bottom: .5px solid var(--dsw-alias-border-l1);',
        '  padding-bottom: 10px;',
        '}',
        '.tv-tab-group {',
        '  display: flex;',
        '  align-items: center;',
        '  gap: 6px;',
        '  flex-wrap: wrap;',
        '}',
        '.tv-chip {',
        '  appearance: none;',
        '  border: none;',
        '  border-radius: var(--dsw-radius-full, 999px);',
        '  background: var(--dsw-alias-button-secondary-fill, var(--dsw-alias-bg-layer-2));',
        '  color: var(--dsw-alias-label-primary);',
        '  padding: 6px 12px;',
        '  font-size: var(--dsw-font-size-label-sm, 12px);',
        '  line-height: 16px;',
        '  font-weight: var(--dsw-font-weight-medium, 500);',
        '  white-space: nowrap;',
        '  flex-shrink: 0;',
        '  cursor: pointer;',
        '  transition: background-color .14s ease, color .14s ease;',
        '}',
        '.tv-chip:hover {',
        '  background: var(--dsw-alias-interactive-bg-hover);',
        '}',
        '.tv-chip-active {',
        '  background: var(--dsw-alias-button-primary-fill);',
        '  color: var(--dsw-alias-label-primary-foreground);',
        '}',
        '.tv-chip-active:hover {',
        '  background: var(--dsw-alias-button-primary-fill-hover, var(--dsw-alias-button-primary-fill));',
        '  color: var(--dsw-alias-label-primary-foreground);',
        '}',
        '.tv-card-list {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 8px;',
        '}',
        '.tv-card-row {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 12px;',
        '  width: 100%;',
        '  min-height: 54px;',
        '  padding: 10px 12px;',
        '  border: .5px solid var(--dsw-alias-border-l1);',
        '  border-radius: var(--dsw-radius-lg, 12px);',
        '  background: var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1));',
        '  color: var(--dsw-alias-label-primary);',
        '  text-align: left;',
        '  cursor: pointer;',
        '  transition: background-color .14s ease, border-color .14s ease;',
        '  box-sizing: border-box;',
        '}',
        '.tv-card-row:hover {',
        '  background: var(--dsw-alias-card-fill-hover, var(--dsw-alias-interactive-bg-hover));',
        '  border-color: var(--dsw-alias-border-l2);',
        '}',
        '.tv-card-row-active {',
        '  border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-label-primary));',
        '  background: var(--dsw-alias-card-fill-hover, var(--dsw-alias-bg-layer-2));',
        '}',
        '.tv-card-row-main {',
        '  display: flex;',
        '  align-items: center;',
        '  gap: 10px;',
        '  min-width: 0;',
        '  flex: 1;',
        '}',
        '.tv-card-tile {',
        '  display: inline-flex;',
        '  align-items: center;',
        '  justify-content: center;',
        '  width: 32px;',
        '  height: 32px;',
        '  border-radius: var(--dsw-radius-md, 8px);',
        '  background: var(--dsw-alias-card-tile-fill, var(--dsw-alias-bg-layer-2));',
        '  color: var(--dsw-alias-label-secondary);',
        '  flex-shrink: 0;',
        '}',
        '.tv-card-texts {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 2px;',
        '  min-width: 0;',
        '  flex: 1;',
        '}',
        '.tv-card-title {',
        '  font-size: var(--dsw-font-size-label-md, 13px);',
        '  font-weight: var(--dsw-font-weight-semibold, 600);',
        '  color: var(--dsw-alias-label-primary);',
        '  white-space: nowrap;',
        '  overflow: hidden;',
        '  text-overflow: ellipsis;',
        '}',
        '.tv-card-sub {',
        '  font-size: var(--dsw-font-size-body-xs, 12px);',
        '  color: var(--dsw-alias-label-secondary);',
        '  white-space: nowrap;',
        '  overflow: hidden;',
        '  text-overflow: ellipsis;',
        '}',
        '.tv-field-label {',
        '  font-size: var(--dsw-font-size-label-sm, 12px);',
        '  font-weight: var(--dsw-font-weight-medium, 500);',
        '  color: var(--dsw-alias-label-secondary);',
        '  margin-bottom: 4px;',
        '}',
        '.tv-input, .tv-textarea {',
        '  width: 100%;',
        '  box-sizing: border-box;',
        '  border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));',
        '  border-radius: var(--dsw-radius-lg, 12px);',
        '  background: var(--dsw-alias-bg-layer-1);',
        '  color: var(--dsw-alias-label-primary);',
        '  padding: 9px 12px;',
        '  font: inherit;',
        '  font-size: var(--dsw-font-size-body-sm, 13px);',
        '  outline: none;',
        '  transition: border-color .14s ease;',
        '}',
        '.tv-input:focus, .tv-textarea:focus {',
        '  border-color: var(--dsw-alias-border-focus, var(--dsw-alias-label-secondary));',
        '}',
        '.tv-textarea {',
        '  min-height: 76px;',
        '  resize: vertical;',
        '}',
        '.tv-input::placeholder, .tv-textarea::placeholder {',
        '  color: var(--dsw-alias-label-tertiary);',
        '}',
        '.tv-progressive-layer {',
        '  display: flex;',
        '  flex-direction: column;',
        '  gap: 10px;',
        '  padding-top: 10px;',
        '  border-top: .5px solid var(--dsw-alias-border-l1);',
        '}',
        '.tv-empty {',
        '  padding: 28px 16px;',
        '  text-align: center;',
        '  color: var(--dsw-alias-label-tertiary);',
        '  font-size: var(--dsw-font-size-body-sm, 13px);',
        '}',
        '.tv-row-between {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: space-between;',
        '  gap: 8px;',
        '}',
        '[role="dialog"]:has(.tv-modal-body) {',
        '  width: min(520px, 92vw) !important;',
        '  max-height: 90vh;',
        '  overflow-y: auto;',
        '  gap: 8px !important;',
        '}',
        '[role="dialog"]:has(.tv-modal-body) > div > div:nth-child(2) {',
        '  margin-top: 4px !important;',
        '}',
      ].join('\n');
      document.head.appendChild(style);
    }

    function activateSessionTabs(sessionId) {
      if (!sessionId || activatedSessions[sessionId]) return;
      if (uiConversationRef && typeof uiConversationRef.binding === 'function') {
        try {
          uiConversationRef.binding(sessionId).activate('tarven-shell-active');
          activatedSessions[sessionId] = true;
        } catch (e) {}
      }
    }

    function switchToConversationTab(tabLabel) {
      try {
        var header = document.querySelector('[data-slot="conversation.header"]');
        var buttons = header
          ? header.querySelectorAll('button')
          : document.querySelectorAll('button');
        for (var i = 0; i < buttons.length; i++) {
          var btn = buttons[i];
          var txt = (btn.textContent || '').trim();
          if (txt === tabLabel) {
            btn.click();
            return true;
          }
        }
      } catch (e) {}
      return false;
    }

    function cleanNarrativeMarkdown(raw) {
      if (!raw || typeof raw !== 'string') return '';
      var lines = raw.split('\n');
      var kept = [];
      for (var i = 0; i < lines.length; i++) {
        var trimmed = lines[i].trim();
        if (!trimmed) continue;
        if (trimmed.indexOf('hash:') !== -1 || trimmed.indexOf('Observer') !== -1) continue;
        if (trimmed.indexOf('PROFILE.md') !== -1 || trimmed.indexOf('DIRECTION.md') !== -1) continue;
        if (trimmed.indexOf('SUMMARY.md') !== -1 || trimmed.indexOf('HYPOTHESES.md') !== -1) continue;
        kept.push(lines[i]);
      }
      return kept.join('\n').trim();
    }

    function extractOneLinePreview(summary, rawMarkdown) {
      if (summary && summary.trim()) return summary.trim();
      if (!rawMarkdown) return '点击查看完整档案';
      var lines = rawMarkdown.split('\n');
      for (var i = 0; i < lines.length; i++) {
        var l = lines[i].trim();
        if (!l || l.indexOf('#') === 0) continue;
        if (l.indexOf('- ') === 0) return l.slice(2).trim();
        return l;
      }
      return '点击查看完整档案';
    }

    function renderMarkdownOrText(content) {
      var cleaned = cleanNarrativeMarkdown(content);
      if (!cleaned) {
        return h(
          'div',
          { className: 'tv-empty' },
          '随着故事推进与你的反馈，这里会逐渐记录下属于你的独特设定与轨迹。'
        );
      }
      var lines = cleaned.split('\n');
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            fontSize: 'var(--dsw-font-size-body-md, 14px)',
            lineHeight: '1.75',
            color: 'var(--dsw-alias-label-primary)',
          },
        },
        lines.map(function (line, idx) {
          var t = line.trim();
          if (t.indexOf('## ') === 0) {
            return h(
              'div',
              {
                key: idx,
                style: {
                  fontWeight: 600,
                  fontSize: 'var(--dsw-font-size-label-md, 13px)',
                  marginTop: idx > 0 ? '6px' : '0',
                },
              },
              t.slice(3)
            );
          }
          if (t.indexOf('# ') === 0) {
            return h(
              'div',
              {
                key: idx,
                style: {
                  fontWeight: 600,
                  fontSize: 'var(--dsw-font-size-title-sm, 15px)',
                },
              },
              t.slice(2)
            );
          }
          return h('div', { key: idx }, t);
        })
      );
    }

    function renderActionButton(label, onClick, variant, disabled) {
      if (Button) {
        return h(
          Button,
          {
            variant: variant || 'secondary',
            size: 'sm',
            disabled: Boolean(disabled),
            onClick: onClick,
            style: { flexShrink: 0, whiteSpace: 'nowrap' },
          },
          label
        );
      }
      return h(
        'button',
        {
          type: 'button',
          className: variant === 'primary' ? 'tv-chip tv-chip-active' : 'tv-chip',
          style: { flexShrink: 0, whiteSpace: 'nowrap' },
          disabled: Boolean(disabled),
          onClick: onClick,
        },
        label
      );
    }

    // Create a brand-new DSH session via DSH's sessions service and open it in the conversation panel
    function createAndOpenFreshDshSession(bindGameId, chapterId, explicitWorkspaceId) {
      if (layoutRef && typeof layoutRef.selectPanel === 'function') {
        try {
          layoutRef.selectPanel(null);
        } catch (e) {}
      }

      var workspaceId = explicitWorkspaceId || (sharedStore.state && sharedStore.state.game && sharedStore.state.game.gameId === bindGameId && sharedStore.state.game.workspaceId);
      if (sessionsRef && typeof sessionsRef.create === 'function' && workspaceId) {
        return sessionsRef
          .create({ workspaceId: workspaceId })
          .then(async function (created) {
            var newSessionId =
              typeof created === 'string'
                ? created
                : created && (created.sessionId || created.id);
            if (newSessionId) {
              if (bindGameId) {
                await remoteCall('/bind', { gameId: bindGameId, chapterId: chapterId, dshSessionId: newSessionId });
              }
              currentDshSessionId = newSessionId;
              currentDshSessionIsBlank = false;
              if (bindGameId) {
                sessionGameMap[newSessionId] = bindGameId;
              }
              activateSessionTabs(newSessionId);
              if (uiWorkspaceRef && typeof uiWorkspaceRef.openSession === 'function') {
                uiWorkspaceRef.openSession(newSessionId);
              }
              if (layoutRef && typeof layoutRef.selectPanel === 'function') {
                try {
                  layoutRef.selectPanel(null);
                } catch (e) {}
              }
            }
            return newSessionId || null;
          })
          .catch(function (error) { throw error; });
      }

      return Promise.reject(new Error('未找到故事工作区'));
    }

    function submitPromptInDshSession(targetSessionId, promptTextToSend) {
      if (!promptTextToSend) return;
      var attempts = 0;
      var maxAttempts = 50;

      function trySubmit() {
        attempts++;
        switchToConversationTab('对话');
        switchToConversationTab('Chat');
        var composerEl = document.querySelector('[data-composer-input="true"]');
        if (composerEl && typeof composerEl.focus === 'function') {
          composerEl.focus();
        }

        var actions = targetSessionId
          ? inputActionsBySession[targetSessionId]
          : latestInputActions;

        if (actions && typeof actions.setDraft === 'function' && typeof actions.submit === 'function') {
          try {
            actions.setDraft(promptTextToSend);
            setTimeout(function () {
              try {
                actions.submit();
              } catch (e) {}
            }, 80);
          } catch (e) {}
          return;
        }

        if (attempts < maxAttempts) {
          setTimeout(trySubmit, 60);
        }
      }

      setTimeout(trySubmit, 100);
    }

    function openStorySession(result, gameId) {
      if (result.dshSessionId && uiWorkspaceRef) {
        currentDshSessionId = result.dshSessionId;
        sessionGameMap[result.dshSessionId] = gameId;
        uiWorkspaceRef.openSession(result.dshSessionId);
        return sharedStore.refresh(gameId, result.dshSessionId, false);
      }
      return createAndOpenFreshDshSession(gameId).then(function(id) { return sharedStore.refresh(gameId, id, false); });
    }

    // Switch DSH WebUI to a fresh native chat session and optionally send an initial message
    function openFreshNativeDshChatSession(promptTextToSend, bindGameId, chapterId, workspaceId) {
      return createAndOpenFreshDshSession(bindGameId, chapterId, workspaceId).then(function (newSessionId) {
        if (newSessionId && bindGameId) {
          return sharedStore.refresh(bindGameId, newSessionId, false).then(function () { submitPromptInDshSession(newSessionId, promptTextToSend); return newSessionId; });
        }
        return newSessionId;
      });
    }

    // Both entry points read persisted chapters before deciding whether to create or navigate.
    var mainlineLaunches = {};
    function launchMainlineChapter(workspaceId, previousChapterId) {
      if (mainlineLaunches[workspaceId]) return mainlineLaunches[workspaceId];
      var pending = remoteCall('/workspace/state', { workspaceId: workspaceId }).then(function(state) {
        if (!state || !state.game || !state.game.coCreation.confirmed) throw new Error('请先完成开篇共创');
        var chapters = (state.chapters || []).filter(function(c) { return c.kind === 'mainline'; });
        var next;
        if (previousChapterId) {
          var previous = chapters.find(function(c) { return c.id === previousChapterId; });
          if (!previous || previous.status !== 'archived') throw new Error('请先确认归档当前章节');
          next = chapters.find(function(c) { return c.number === previous.number + 1; });
        } else {
          // A failed session creation can leave a chapter without a session; retry that chapter.
          next = chapters.find(function(c) { return c.status !== 'archived'; });
          if (next && next.sessionId) throw new Error('请先结束并确认归档当前主线章节');
        }
        return (next ? Promise.resolve(next) : remoteCall('/chapters/create', { gameId: state.game.gameId, kind: 'mainline' }))
          .then(function(chapter) {
            if (chapter.sessionId) {
              if (layoutRef) layoutRef.selectPanel(null);
              return openStorySession({ dshSessionId: chapter.sessionId }, state.game.gameId);
            }
            return openFreshNativeDshChatSession('请开启本章第一幕。', state.game.gameId, chapter.id, workspaceId);
          });
      });
      mainlineLaunches[workspaceId] = pending.finally(function() { delete mainlineLaunches[workspaceId]; });
      return mainlineLaunches[workspaceId];
    }

    var sharedStore = {
      state: null,
      listeners: [],
      // Modals are strictly limited to simple lightweight interactions (`turn_feedback`) per AGENTS.md
      activeModal: null, // null | { kind: 'turn_feedback', payload?: any }
      subscribe: function (fn) {
        this.listeners.push(fn);
        return function () {
          sharedStore.listeners = sharedStore.listeners.filter(function (l) {
            return l !== fn;
          });
        };
      },
      notify: function () {
        var snap = { state: this.state, activeModal: this.activeModal };
        this.listeners.forEach(function (fn) {
          fn(snap);
        });
      },
      openModal: function (kind, payload) {
        this.activeModal = { kind: kind, payload: payload || {} };
        this.notify();
      },
      closeModal: function () {
        this.activeModal = null;
        this.notify();
      },
      refresh: function (gameId, dshSessionId, isBlank) {
        var effectiveSessionId = dshSessionId || currentDshSessionId;
        var effectiveGameId =
          gameId || (effectiveSessionId ? sessionGameMap[effectiveSessionId] : undefined);
        if (gameId && effectiveSessionId) {
          sessionGameMap[effectiveSessionId] = gameId;
        }
        return remoteCall('/state', { gameId: effectiveGameId, dshSessionId: effectiveSessionId })
          .then(function (data) {
            if (effectiveSessionId && data && data.game && data.game.gameId) {
              sessionGameMap[effectiveSessionId] = data.game.gameId;
            }
            if (effectiveSessionId && currentDshSessionId && effectiveSessionId !== currentDshSessionId) return data;
            (data.feedbackFailures || []).forEach(function(failure) {
              if (seenFeedbackFailures.has(failure.feedbackEventId)) return;
              seenFeedbackFailures.add(failure.feedbackEventId);
              showToast(failure.message, 'error');
            });
            sharedStore.state = data;
            sharedStore.notify();
            return data;
          })
          .catch(function () {
            if (effectiveSessionId === currentDshSessionId) {
              sharedStore.state = null;
              sharedStore.notify();
            }
          });
      },
    };

    var seenFeedbackFailures = new Set();
    function postTarven(endpoint, body) {
      if (['/entities/upsert', '/feedback', '/preference-correction'].includes(endpoint)) body = Object.assign({}, body, { dshSessionId: currentDshSessionId });
      return remoteCall(endpoint, body);
    }

    function showToast(msg, type) {
      if (Toast && typeof Toast[type || 'success'] === 'function') {
        Toast[type || 'success'](msg);
      } else if (Toast && typeof Toast.info === 'function') {
        Toast.info(msg);
      }
    }

    function triggerStartNewStorySession(inheritFromGameId) {
      if (isStartingNewStory) return Promise.resolve();
      isStartingNewStory = true;
      return postTarven('/games/co-create/start', {
        skipInitialLlmGreeting: true,
        inheritFromGameId: inheritFromGameId,
      })
        .then(function (res) {
          var createdGame = res && res.game;
          var createdGameId = createdGame && createdGame.gameId;
          return createAndOpenFreshDshSession(createdGameId, undefined, createdGame.workspaceId).then(function (newSessionId) {
            if (newSessionId && createdGameId) {
              sessionGameMap[newSessionId] = createdGameId;
            }
            return sharedStore.refresh(createdGameId, newSessionId, false).then(function () {
              showToast('已开启新篇共创会话', 'success');
              submitPromptInDshSession(newSessionId, '开启新篇');
            });
          });
        })
        .catch(function (error) {
          console.error('Tarven 开启新篇失败', error);
          showToast('开启新篇遇到问题，请重试', 'error');
          throw error;
        })
        .finally(function () {
          setTimeout(function () {
            isStartingNewStory = false;
          }, 400);
        });
    }

    function useSharedTarvenState() {
      var _snap = useState({ state: sharedStore.state, activeModal: sharedStore.activeModal });
      var snap = _snap[0];
      var setSnap = _snap[1];

      useEffect(function () {
        ensureStylesInjected();
        var unsub = sharedStore.subscribe(setSnap);
        if (!sharedStore.state) {
          sharedStore.refresh();
        }
        return function () {
          unsub();
        };
      }, []);

      return snap;
    }

    // ============================================================================
    // Peer Tab 1 (`conversation.view` id: 'tarven-codex'): 设定集
    // Full-page view for complex character profiles, locations, world settings,
    // and Codex Preference Feedback with an always-available optional input box.
    // ============================================================================
    function PlayerCharacterEditor(props) {
      var profile = props.profile || {name:'',description:'',revision:0};
      var nameState=useState(profile.name), descriptionState=useState(profile.description), busyState=useState(false), errorState=useState('');
      useEffect(function(){nameState[1](profile.name);descriptionState[1](profile.description);errorState[1]('');},[props.game && props.game.gameId,profile.revision]);
      function save() {
        busyState[1](true);errorState[1]('');
        postTarven('/player-character/update',{dshSessionId:currentDshSessionId,revision:profile.revision,name:nameState[0],description:descriptionState[0]})
          .then(function(){return sharedStore.refresh(props.game.gameId);})
          .catch(function(e){errorState[1](e.message);}).finally(function(){busyState[1](false);});
      }
      if (!props.game || !props.game.coCreation.confirmed) return h('p',null,'请在共创对话中为自己取名并确认角色设定。');
      return h('div',{className:'tv-longtext-box','data-testid':'tarven-player-editor'},
        h('h3',null,'我的角色'),h('p',null,'你可以直接修改自己的名字与资料，保存后用于后续故事。'),
        h('label',null,'我的名字',h('input',{className:'tv-input',value:nameState[0],disabled:busyState[0],onChange:function(e){nameState[1](e.target.value);}})),
        h('label',null,'我的资料',h('textarea',{className:'tv-textarea',rows:16,value:descriptionState[0],disabled:busyState[0],onChange:function(e){descriptionState[1](e.target.value);}})),
        errorState[0] ? h('p',{role:'alert'},errorState[0]) : null,
        renderActionButton(busyState[0]?'保存中…':'保存我的资料',save,'primary',busyState[0] || !nameState[0].trim()));
    }

    function TarvenCodexTabView() {
      var snap = useSharedTarvenState();
      var state = snap.state;
      var activeGame = state && state.game;
      var cards = (state && state.cards) || [];
      var worldFiles = (state && state.worldFiles) || {};
      var subjects = state && state.subjects || [];
      var locations = cards.filter(function (c) {
        return c.type === 'location';
      });
      // Subject ownership is broader than the cast. Preserve character cards
      // that predate the subject registry, and merge simple subjects by ID.
      var characters = cards.filter(function (c) {
        return c.type === 'character' && c.id !== 'protagonist';
      }).map(function (card) {
        return Object.assign({}, card, {
          subject: subjects.find(function (s) { return s.id === card.id; }),
          hasCharacterProfile: true,
        });
      });
      subjects.forEach(function (subject) {
        if (subject.id === 'protagonist' || subject.kind === 'location' || subject.kind === 'world_fact') return;
        if (cards.some(function (card) { return card.id === subject.id; })) return;
        characters.push({
          id: subject.id, name: subject.name, type: 'character',
          content: subject.knownFacts, summary: subject.knownFacts,
          subject: subject, hasCharacterProfile: false,
        });
      });

      var sceneForm=useState({spaceType:'',owner:'',parentSceneId:'',atmosphere:''});
      var collapsedState=useState({});
      var currentScene=state && state.sceneState && state.sceneState.current;
      function scenePath(id) {var result=[],seen={};while(id && !seen[id]){seen[id]=true;var item=locations.find(function(c){return c.id===id;});if(!item)break;result.unshift(item);id=item.parentSceneId;}return result;}
      var currentPath=scenePath(currentScene);
      function sceneLinks(items){return items.map(function(item){return h('button',{key:item.id,className:'tv-card-row',onClick:function(){selectEntityCard(item);}},item.name);});}
      function sceneTree(parent,depth){return locations.filter(function(c){return (c.parentSceneId || null)===parent;}).flatMap(function(c){var hidden=collapsedState[0][c.id] && !currentPath.some(function(p){return p.id===c.id;});return [Object.assign({},c,{depth:depth})].concat(hidden?[]:sceneTree(c.id,depth+1));});}
      var _tab = useState('character');
      var tab = _tab[0];
      var setTab = _tab[1];

      var _creating = useState(false);
      var creating = _creating[0];
      var setCreating = _creating[1];

      var _newName = useState('');
      var newName = _newName[0];
      var setNewName = _newName[1];

      var _newDesc = useState('');
      var newDesc = _newDesc[0];
      var setNewDesc = _newDesc[1];

      var _busy = useState(false);
      var busy = _busy[0];
      var setBusy = _busy[1];

      var _selectedId = useState(requestedCharacterId);
      var selectedId = _selectedId[0];
      var setSelectedId = _selectedId[1];

      useEffect(function () {
        if (requestedCharacterId) {
          setSelectedId(requestedCharacterId);
          setTab(requestedCharacterId === 'protagonist' ? 'player' : 'character');
          requestedCharacterId = null;
        }
      }, [snap]);

      var _stance = useState(null);
      var stance = _stance[0];
      var setStance = _stance[1];

      var _followUpChoice = useState('high');
      var followUpChoice = _followUpChoice[0];
      var setFollowUpChoice = _followUpChoice[1];

      var _freeText = useState('');
      var freeText = _freeText[0];
      var setFreeText = _freeText[1];

      var listToRender = tab === 'character' ? characters : tab === 'location' ? sceneTree(null,0) : [];
      var selectedEntity = null;
      var selectableEntities=tab==='location'?locations:listToRender;
      if (tab !== 'world' && selectableEntities.length > 0) {
        selectedEntity =
          selectableEntities.find(function (item) {
            return item.id === selectedId;
          }) || selectableEntities[0];
      }

      function selectEntityCard(card) {
        setSelectedId(card.id);
        setStance(null);
        setFollowUpChoice(card.type === 'character' ? 'high' : 'yes');
        setFreeText('');
      }

      function handleCreateEntity() {
        if (!activeGame || !newName.trim()) return;
        setBusy(true);
        var entityType = tab === 'location' ? 'location' : 'character';
        postTarven('/entities/upsert', {
          gameId: activeGame.gameId,
          entityType: entityType,
          name: newName.trim(),
          summary: newDesc.trim() || newName.trim(),
          structure:newDesc.trim(),spaceType:sceneForm[0].spaceType,owner:sceneForm[0].owner,parentSceneId:sceneForm[0].parentSceneId || null,atmosphere:sceneForm[0].atmosphere,
        })
          .then(function () {
            setNewName('');
            setNewDesc('');
            setCreating(false);
            showToast('已加入故事设定集', 'success');
            return sharedStore.refresh(activeGame.gameId);
          })
          .finally(function () {
            setBusy(false);
          });
      }

      function handleSaveCodexPreference() {
        if (!activeGame) return;
        var hasText = Boolean(freeText.trim());
        if (!stance && !hasText) return;
        var effectivePolarity = stance || 'dislike';
        setBusy(true);

        var uiEntry = 'world_fact_card';
        var target = { type: 'world_fact', id: 'world-setting' };
        var isChar = false;
        var isLoc = false;

        if (tab === 'character' && selectedEntity) {
          uiEntry = 'character_card';
          target = { type: 'character', id: selectedEntity.id };
          isChar = true;
        } else if (tab === 'location' && selectedEntity) {
          uiEntry = 'location_card';
          target = { type: 'location', id: selectedEntity.id };
          isLoc = true;
        }

        var targetName = selectedEntity ? selectedEntity.name : '世界背景设定';

        postTarven('/feedback', {
          gameId: activeGame.gameId,
          uiEntry: uiEntry,
          target: target,
          polarity: effectivePolarity,
          continueSeeingRating: isChar ? followUpChoice : undefined,
          exploreMore: isLoc ? followUpChoice === 'yes' : undefined,
          freeText: freeText.trim() || '',
        })
          .then(function () {
            showToast('已记录你对「' + targetName + '」的设定偏好与要求', 'success');
            setStance(null);
            setFreeText('');
            return sharedStore.refresh(activeGame.gameId);
          })
          .catch(function (error) { showToast(error.message || '提交失败，请重试', 'error'); })
          .finally(function () {
            setBusy(false);
          });
      }

      var canSubmitPref = Boolean(stance || freeText.trim());

      return h(
        'div',
        { className: 'tv-peer-tab-view', 'data-testid': 'tarven-tab-codex' },
        h(
          'div',
          { className: 'tv-peer-header' },
          h(
            'div',
            { className: 'tv-peer-title-group' },
            h(
              'span',
              { className: 'tv-peer-title' },
              activeGame ? '《' + activeGame.title + '》设定集' : '故事设定集'
            ),
            h(
              'span',
              { className: 'tv-peer-sub' },
              '收录故事中的登场人物、场景风物与世界背景，并可随时记录你的设定偏好或改进要求'
            )
          ),
          h(
            'div',
            { className: 'tv-tab-group' },
            [
              { id: 'player', label: '我的角色' },
              { id: 'character', label: '登场人物 (' + characters.length + ')' },
              { id: 'location', label: '场景风物 (' + locations.length + ')' },
              { id: 'world', label: '世界背景' },
            ].map(function (t) {
              return h(
                'button',
                {
                  key: t.id,
                  type: 'button',
                  className: 'tv-chip' + (tab === t.id ? ' tv-chip-active' : ''),
                  onClick: function () {
                    setTab(t.id);
                    setCreating(false);
                    setStance(null);
                    setFreeText('');
                  },
                },
                t.label
              );
            }),
            (tab === 'character' || tab === 'location')
              ? renderActionButton(
                  creating ? '收起表单' : tab === 'character' ? '+ 补充人物' : '+ 补充场景',
                  function () {
                    setCreating(!creating);
                  },
                  'ghost',
                  false
                )
              : null
          )
        ),
        creating && (tab === 'character' || tab === 'location')
          ? h(
              'div',
              { className: 'tv-pref-box' },
              h(
                'div',
                { className: 'tv-field-label' },
                tab === 'character' ? '新增登场人物档案' : '新增场景风物档案'
              ),
              h('input', {
                className: 'tv-input',
                placeholder: tab === 'character' ? '人物姓名或称呼' : '场景或地点名称',
                value: newName,
                onChange: function (e) {
                  setNewName(e.target.value);
                },
              }),
              tab==='location' ? h('div',null,
                ['spaceType','owner','atmosphere'].map(function(k){return h('label',{key:k},{spaceType:'空间类型',owner:'归属名字',atmosphere:'氛围'}[k],h(k==='atmosphere'?'textarea':'input',{className:'tv-input',value:sceneForm[0][k],onChange:function(e){sceneForm[1](Object.assign({},sceneForm[0],{[k]:e.target.value}));}}));}),
                h('label',null,'所属空间',h('select',{className:'tv-input',value:sceneForm[0].parentSceneId,onChange:function(e){sceneForm[1](Object.assign({},sceneForm[0],{parentSceneId:e.target.value}));}},h('option',{value:''},'顶层空间'),locations.map(function(c){return h('option',{key:c.id,value:c.id},c.name);})))):null,
              h('textarea', {
                className: 'tv-textarea',
                placeholder:
                  tab === 'character'
                    ? '描述TA的身份、气场、性格特征或与你的渊源'
                    : '描述通常的空间结构与设施',
                value: newDesc,
                onChange: function (e) {
                  setNewDesc(e.target.value);
                },
              }),
              h(
                'div',
                { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                renderActionButton(
                  '取消',
                  function () {
                    setCreating(false);
                  },
                  'ghost',
                  busy
                ),
                renderActionButton(
                  '加入设定集',
                  handleCreateEntity,
                  'primary',
                  busy || !newName.trim()
                )
              )
            )
          : null,
        tab === 'player' ? h(PlayerCharacterEditor, { game: activeGame, profile: state && state.playerCharacter }) : tab === 'world'
          ? h(
              'div',
              { className: 'tv-codex-detail' },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                h('div', { className: 'tv-field-label' }, '世界观设定'),
                h('div', { className: 'tv-longtext-box' }, renderMarkdownOrText(worldFiles['WORLD.md']))
              ),
              // Codex Preference Box for World Setting (with optional input box)
              h(
                'div',
                { className: 'tv-pref-box' },
                h('div', { className: 'tv-field-label' }, '世界设定偏好与改进要求'),
                h(
                  'div',
                  { className: 'tv-tab-group' },
                  [
                    { id: 'like', label: '很吸引我' },
                    { id: 'dislike', label: '不太感冒' },
                    { id: 'uninterested', label: '略显平淡' },
                  ].map(function (opt) {
                    return h(
                      'button',
                      {
                        key: opt.id,
                        type: 'button',
                        className: 'tv-chip' + (stance === opt.id ? ' tv-chip-active' : ''),
                        onClick: function () {
                          setStance(opt.id);
                        },
                      },
                      opt.label
                    );
                  })
                ),
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                  h(
                    'div',
                    { className: 'tv-field-label' },
                    '补充感受或改进要求（可选）'
                  ),
                  h('textarea', {
                    className: 'tv-textarea',
                    'data-testid': 'tarven-codex-optional-input',
                    placeholder: '选填：明确提出你对当前世界观设定的具体感受或改进要求……',
                    value: freeText,
                    onChange: function (e) {
                      setFreeText(e.target.value);
                    },
                  })
                ),
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'flex-end' } },
                  renderActionButton(
                    busy ? '保存中…' : '保存设定偏好',
                    handleSaveCodexPreference,
                    'primary',
                    busy || !canSubmitPref
                  )
                )
              )
            )
          : listToRender.length === 0
            ? h(
                'div',
                { className: 'tv-longtext-box' },
                h(
                  'div',
                  { className: 'tv-empty' },
                  tab === 'character'
                    ? '随着剧情展开，登场的人物会自动收录在这里；你也可以点击右上角「+ 补充人物」随时添加。'
                    : '随着旅途推进，踏足过的场景会收录在这里；你也可以点击右上角「+ 补充场景」随时添加。'
                )
              )
            : h(
                'div',
                { className: 'tv-codex-grid' },
                // Left column: entity directory list
                h(
                  'div',
                  { className: 'tv-codex-sidebar' },
                  listToRender.map(function (item) {
                    var isSelected = selectedEntity && selectedEntity.id === item.id;
                    return h(
                      'button',
                      {
                        key: item.id,
                        type: 'button',
                        className: 'tv-card-row' + (isSelected ? ' tv-card-row-active' : ''),
                        onClick: function () {
                          selectEntityCard(item);
                        },
                      },
                      h(
                        'div',
                        { className: 'tv-card-row-main' },
                        h(
                          'span',
                          { className: 'tv-card-tile' },
                          tab === 'character' && IconUserOutlineRegular
                            ? h(IconUserOutlineRegular, { width: 16, height: 16 })
                            : IconGlobeOutlineRegular
                              ? h(IconGlobeOutlineRegular, { width: 16, height: 16 })
                              : '·'
                        ),
                        h(
                          'div',
                          { className: 'tv-card-texts' },
                          h('span', { className: 'tv-card-title',style:{paddingLeft:((item.depth||0)*16)+'px'} }, item.name, item.id===currentScene?' · 当前所在':'',tab==='location' ? h('span',{role:'button',tabIndex:0,onClick:function(e){e.stopPropagation();collapsedState[1](Object.assign({},collapsedState[0],{[item.id]:!collapsedState[0][item.id]}));}},collapsedState[0][item.id]?' ▸':' ▾'):null),
                          h(
                            'span',
                            { className: 'tv-card-sub' },
                            extractOneLinePreview(item.summary, item.content)
                          )
                        )
                      ),
                      IconChevronRightOutlineRegular
                        ? h(IconChevronRightOutlineRegular, {
                            width: 16,
                            height: 16,
                            style: { color: 'var(--dsw-alias-label-tertiary)', flexShrink: 0 },
                          })
                        : h('span', { className: 'tv-dock-meta' }, '›')
                    );
                  })
                ),
                // Right column: full long-form entity details + Codex Preference Box with optional input
                selectedEntity
                  ? h(
                      'div',
                      { className: 'tv-codex-detail' },
                      h(
                        'div',
                        { className: 'tv-longtext-box' },
                        h(
                          'div',
                          {
                            className: 'tv-row-between',
                            style: {
                              marginBottom: '10px',
                              paddingBottom: '8px',
                              borderBottom: '.5px solid var(--dsw-alias-border-l1)',
                            },
                          },
                          h('span', { className: 'tv-peer-title' }, selectedEntity.name),
                          h(
                            'span',
                            { className: 'tv-dock-meta' },
                            selectedEntity.type === 'character' ? (selectedEntity.subject && !selectedEntity.hasCharacterProfile ? '主体资料' : '人物档案') : '场景风物档案'
                          )
                        ),
                        tab==='location' ? h('nav',{'aria-label':'空间关系'},h('div',null,'空间路径：',sceneLinks(scenePath(selectedEntity.id))),h('div',null,'子空间：',sceneLinks(locations.filter(function(c){return c.parentSceneId===selectedEntity.id;}))),h('div',null,'同级空间：',sceneLinks(locations.filter(function(c){return c.id!==selectedEntity.id && c.parentSceneId===selectedEntity.parentSceneId;})))):null,
                        renderMarkdownOrText(selectedEntity.content),

                        tab==='character' ? h('details',null,h('summary',null,'事迹'),(state.eventLogs||[]).filter(function(e){return e.ownerIds.indexOf(selectedEntity.id)!==-1;}).map(function(e){return h('div',{key:e.id,className:'tv-longtext-box'},renderMarkdownOrText(e.text),h('span',null,e.sourceRanges.map(function(r){return r.startLine+':'+r.endLine;}).join('、')));})):null
                      ),
                      h(
                        'div',
                        { className: 'tv-pref-box', hidden:selectedEntity.id==='protagonist' },
                        h(
                          'div',
                          { className: 'tv-field-label' },
                          selectedEntity.type === 'character'
                            ? '人物设定偏好：你对「' + selectedEntity.name + '」的整体印象如何？'
                            : '场景设定偏好：你对「' + selectedEntity.name + '」的氛围感受如何？'
                        ),
                        h(
                          'div',
                          { className: 'tv-tab-group' },
                          [
                            { id: 'like', label: '很吸引我' },
                            { id: 'dislike', label: '不太感冒' },
                            { id: 'uninterested', label: '略显平淡' },
                          ].map(function (opt) {
                            return h(
                              'button',
                              {
                                key: opt.id,
                                type: 'button',
                                className: 'tv-chip' + (stance === opt.id ? ' tv-chip-active' : ''),
                                onClick: function () {
                                  setStance(opt.id);
                                  var isChar = selectedEntity.type === 'character';
                                  if (opt.id === 'like') {
                                    setFollowUpChoice(isChar ? 'high' : 'yes');
                                  } else if (opt.id === 'dislike') {
                                    setFollowUpChoice(isChar ? 'low' : 'no');
                                  } else {
                                    setFollowUpChoice(isChar ? 'medium' : 'no');
                                  }
                                },
                              },
                              opt.label
                            );
                          })
                        ),
                        h(
                          'div',
                          { className: 'tv-field-label', style: { marginTop: '4px' } },
                          selectedEntity.type === 'character'
                            ? '后续剧情中，希望如何安排TA的登场频率？'
                            : '后续故事中，是否希望深入探索这里？'
                        ),
                        h(
                          'div',
                          { className: 'tv-tab-group' },
                          (selectedEntity.type === 'character'
                            ? [
                                { id: 'high', label: '多些对手戏与出场' },
                                { id: 'medium', label: '顺其自然' },
                                { id: 'low', label: '减少登场' },
                              ]
                            : [
                                { id: 'yes', label: '希望深入探索' },
                                { id: 'no', label: '暂不深入' },
                              ]
                          ).map(function (f) {
                            return h(
                              'button',
                              {
                                key: f.id,
                                type: 'button',
                                className:
                                  'tv-chip' + (followUpChoice === f.id ? ' tv-chip-active' : ''),
                                onClick: function () {
                                  setFollowUpChoice(f.id);
                                  if (!stance) setStance('like');
                                },
                              },
                              f.label
                            );
                          })
                        ),
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' } },
                          h(
                            'div',
                            { className: 'tv-field-label' },
                            '补充感受或改进要求（可选）'
                          ),
                          h('textarea', {
                            className: 'tv-textarea',
                            'data-testid': 'tarven-codex-optional-input',
                            placeholder:
                              '选填：明确提出你对「' +
                              selectedEntity.name +
                              '」的性格、设定细节或改进要求……',
                            value: freeText,
                            onChange: function (e) {
                              setFreeText(e.target.value);
                            },
                          })
                        ),
                        h(
                          'div',
                          { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                          renderActionButton(
                            busy ? '保存中…' : '保存设定偏好',
                            handleSaveCodexPreference,
                            'primary',
                            busy || !canSubmitPref
                          )
                        )
                      )
                    )
                  : null
              )
      );
    }

    // ============================================================================
    // Peer Tab 2 (`conversation.view` id: 'tarven-timeline'): 故事脉络
    // Full-page view for story chapters, full narrative inspection, and dialogue editing.
    // ============================================================================
    function TarvenTimelineTabView() {
      var state=useSharedTarvenState().state;
      var chosen=useState(null), editing=useState(null), source=useState(null), busy=useState(false);
      var chapters=(state&&state.chapters||[]).filter(function(c){return c.status==='archived';});
      var chapter=chapters.find(function(c){return c.id===chosen[0];})||chapters[0];
      var subjects=(state&&state.subjects||[]);
      function begin(){editing[1]({revision:chapter.revision,events:JSON.parse(JSON.stringify((state.eventLogs||[]).filter(function(e){return e.chapterId===chapter.id;}))),continuation:chapter.continuation||''});}
      function change(index,key,value){var d=Object.assign({},editing[0]);d.events=d.events.map(function(e,i){return i===index?Object.assign({},e,{[key]:value}):e;});editing[1](d);}
      function openSource(event){remoteCall('/archives/source',{gameId:state.game.gameId,chapterId:chapter.id}).then(function(s){source[1]({data:s,ranges:event.sourceRanges});}).catch(function(e){showToast(e.message,'error');});}
      return h('div',{className:'tv-peer-tab-view','data-testid':'tarven-tab-timeline'},h('h2',null,'故事脉络'),!chapter?h('p',null,'尚无已归档章节'):h('div',null,
        h('div',{className:'tv-tab-group'},chapters.map(function(c){return renderActionButton(c.title,function(){chosen[1](c.id);editing[1](null);source[1](null);},'secondary');})),
        h('h3',null,chapter.title),
        (editing[0]?editing[0].events:(state.eventLogs||[]).filter(function(e){return e.chapterId===chapter.id;})).map(function(e,i){return h('section',{key:e.id,className:'tv-longtext-box'},
          editing[0]?h('textarea',{className:'tv-textarea','aria-label':'事件正文',value:e.text,onChange:function(x){change(i,'text',x.target.value);}}):renderMarkdownOrText(e.text),
          editing[0]?h('select',{multiple:true,'aria-label':'事件主体',value:e.ownerIds,onChange:function(x){change(i,'ownerIds',Array.from(x.target.selectedOptions).map(function(o){return o.value;}));}},subjects.map(function(s){return h('option',{key:s.id,value:s.id},s.name);})):e.ownerIds.map(function(id){var s=subjects.find(function(s){return s.id===id;});return renderActionButton(s?s.name:'未知主体',function(){requestedCharacterId=id;sharedStore.notify();switchToConversationTab('设定集');},'secondary');}),
          editing[0]?h('div',null,e.sourceRanges.map(function(r,j){return h('div',{key:j},['startLine','endLine'].map(function(k){return h('input',{type:'number',min:1,'aria-label':k==='startLine'?'起始行':'结束行',value:r[k],onChange:function(x){change(i,'sourceRanges',e.sourceRanges.map(function(v,n){return n===j?Object.assign({},v,{[k]:Number(x.target.value)}):v;}));}});}),renderActionButton('删除范围',function(){change(i,'sourceRanges',e.sourceRanges.filter(function(_,n){return n!==j;}));},'secondary'));}),renderActionButton('添加范围',function(){change(i,'sourceRanges',e.sourceRanges.concat([{startLine:1,endLine:1}]));},'secondary')):h('span',null,e.sourceRanges.map(function(r){return r.startLine+':'+r.endLine;}).join('、')),
          renderActionButton('查看原文',function(){openSource(e);},'secondary'),editing[0]?renderActionButton('删除事件',function(){editing[1](Object.assign({},editing[0],{events:editing[0].events.filter(function(_,j){return j!==i;})}));},'secondary'):null);
        }),
        editing[0]?h('div',null,renderActionButton('添加事件',function(){editing[1](Object.assign({},editing[0],{events:editing[0].events.concat([{id:crypto.randomUUID(),chapterId:chapter.id,text:'',ownerIds:[],sourceRanges:[{startLine:1,endLine:1}]}])}));},'secondary'),h('textarea',{'aria-label':'接续状态',className:'tv-textarea',value:editing[0].continuation,onChange:function(e){editing[1](Object.assign({},editing[0],{continuation:e.target.value}));}}),renderActionButton('保存事件',function(){busy[1](true);remoteCall('/archives/edit',Object.assign({gameId:state.game.gameId,chapterId:chapter.id},editing[0])).then(function(){editing[1](null);return sharedStore.refresh();}).catch(function(e){showToast(e.message,'error');}).finally(function(){busy[1](false);});},'primary',busy[0]),renderActionButton('取消编辑',function(){editing[1](null);},'secondary')):h('div',null,renderMarkdownOrText(chapter.continuation||''),renderActionButton('编辑事件',begin,'secondary')),
        source[0]?h('section',{className:'tv-longtext-box'},h('h3',null,'原文'),renderActionButton('关闭原文',function(){source[1](null);},'secondary'),source[0].data.text.split('\n').map(function(line,i){var selected=source[0].ranges.some(function(r){return i+1>=r.startLine&&i+1<=r.endLine;});return h('div',{key:i,ref:function(el){if(el&&source[0].ranges[0]&&i+1===source[0].ranges[0].startLine)el.scrollIntoView({block:'center'});},style:{whiteSpace:'pre-wrap',background:selected?'var(--dsw-alias-bg-active)':'transparent'}},h('span',null,(i+1)+' '),line);})):null));
    }

    var chapterSetupState = null;
    function TarvenChapterSetup() {
      var state = chapterSetupState;
      var game = state && state.game;
      var _selection = useState(null), selected = _selection[0], setSelected = _selection[1];
      var _kind = useState('episode'), kind = _kind[0], setKind = _kind[1];
      var _characters = useState([]), characters = _characters[0], setCharacters = _characters[1];
      var _search = useState(''), search = _search[0], setSearch = _search[1];
      var _location = useState(''), location = _location[0], setLocation = _location[1];
      var _opening = useState(''), opening = _opening[0], setOpening = _opening[1];
      var _busy = useState(false), busy = _busy[0], setBusy = _busy[1];
      var _error = useState(''), error = _error[0], setError = _error[1];
      if (!game) return h('div', { className: 'tv-empty' }, '请先开启新篇');
      var chapters = state.chapters || [], cards = state.cards || [];
      var chapter = chapters.find(function(c) { return c.id === selected; }) || state.chapter;
      function act(work) {
        setBusy(true); setError('');
        return Promise.resolve().then(work).catch(function(e) { setError(e.message || '操作失败，请重试'); }).finally(function() { setBusy(false); });
      }
      function open(c) {
        return (c.sessionId ? Promise.resolve(c.sessionId) : createAndOpenFreshDshSession(game.gameId, c.id, game.workspaceId)).then(function(id) {
          if (!id) throw new Error('创建章节会话失败');
          currentDshSessionId = id; sessionGameMap[id] = game.gameId;
          uiWorkspaceRef.openSession(id); layoutRef.selectPanel(null);
          return sharedStore.refresh(game.gameId, id);
        });
      }
      function request(route, body) { return postTarven(route, Object.assign({ gameId: game.gameId, chapterId: chapter && chapter.id, dshSessionId: chapter && chapter.sessionId }, body || {})); }
      return h('div', {className:'tv-peer-tab-view'}, error ? h('p',{role:'alert'},error) : null,
        h('section', { className: 'tv-longtext-box' }, h('h3', null, '开启新章'),
          h('select', { className: 'tv-input', value: kind, onChange: function(e) { setKind(e.target.value); } }, h('option', {value:'mainline'}, '主线'), h('option', {value:'episode'}, '单元剧')),
          kind === 'episode' ? h('div', null,
            h('h4', null, '参与人物'), h('input', {className:'tv-input',value:search,placeholder:'搜索人物',onChange:function(e){setSearch(e.target.value);}}), cards.filter(function(c) { return c.type === 'character' && c.name.includes(search); }).map(function(c) {
              return h('label', { key: c.id, className: 'tv-card-row' }, h('input', { type: 'checkbox', checked: characters.indexOf(c.id) !== -1, onChange: function(e) { setCharacters(e.target.checked ? characters.concat(c.id) : characters.filter(function(id) { return id !== c.id; })); } }), c.name, h('details', null, h('summary', null, '阅读档案'), renderMarkdownOrText(c.content)));
            }),
            h('h4', null, '发生地点（一个）'), h('select', { className: 'tv-input', value: location, onChange: function(e) { setLocation(e.target.value); } }, h('option', {value:''}, '请选择地点'), cards.filter(function(c) { return c.type === 'location'; }).map(function(c) { return h('option', {key:c.id,value:c.id}, c.name); })), renderMarkdownOrText((cards.find(function(c) { return c.id === location && c.type === 'location'; }) || {}).content || '')) : null,
          h('textarea', {className:'tv-textarea',value:opening,placeholder:'选填：这一章的开篇意图',onChange:function(e) { setOpening(e.target.value); }}),
          renderActionButton('开启新章', function() { act(function() { return request('/chapters/create', {kind:kind,characterIds:characters,locationId:location,opening:opening}).then(function(c) { setSelected(c.id); return open(c); }); }); }, 'primary', busy || chapters.some(function(c) { return c.kind === kind && c.status !== 'archived'; }))
        ));
    }

    // ============================================================================
    // Peer Tab 3 (`conversation.view` id: 'tarven-preferences'): 阅读偏好
    // Full-page view for current story direction (`DIRECTION.md`) and cross-game preferences.
    // ============================================================================
    function TarvenPreferencesTabView() {
      var snap = useSharedTarvenState();
      var state = snap.state;
      var activeGame = state && state.game;
      var worldFiles = (state && state.worldFiles) || {};
      var summaries = (state && state.summaries) || {};

      var _tab = useState('direction');
      var tab = _tab[0];
      var setTab = _tab[1];

      var _directionNote = useState('');
      var directionNote = _directionNote[0];
      var setDirectionNote = _directionNote[1];

      var _longTermNote = useState('');
      var longTermNote = _longTermNote[0];
      var setLongTermNote = _longTermNote[1];

      var _busy = useState(false);
      var busy = _busy[0];
      var setBusy = _busy[1];

      function handleAddDirectionNote() {
        if (!activeGame || !directionNote.trim()) return;
        setBusy(true);
        postTarven('/preference-correction', {
          gameId: activeGame.gameId,
          domain: 'plot',
          scope: 'current_game',
          action: 'modify',
          directive: directionNote.trim(),
        })
          .then(function () {
            setDirectionNote('');
            showToast('已更新本篇故事的叙事基调', 'success');
            return sharedStore.refresh(activeGame.gameId);
          })
          .finally(function () {
            setBusy(false);
          });
      }

      function handleAddLongTermNote() {
        if (!activeGame || !longTermNote.trim()) return;
        setBusy(true);
        postTarven('/preference-correction', {
          gameId: activeGame.gameId,
          domain: 'writing',
          scope: 'long_term',
          action: 'modify',
          directive: longTermNote.trim(),
        })
          .then(function () {
            setLongTermNote('');
            showToast('已记录阅读偏好要求', 'success');
            return sharedStore.refresh(activeGame.gameId);
          })
          .catch(function (error) { showToast(error.message || '提交失败，请重试', 'error'); })
          .finally(function () {
            setBusy(false);
          });
      }

      var combinedLongTerm = [];
      ['character', 'plot', 'writing', 'scene', 'world'].forEach(function (d) {
        var s = summaries[d];
        if (s && s.trim()) {
          combinedLongTerm.push(s.trim());
        }
      });
      var longTermMarkdown =
        combinedLongTerm.join('\n\n') || (state && state.profileMd ? state.profileMd : '');

      return h(
        'div',
        { className: 'tv-peer-tab-view', 'data-testid': 'tarven-tab-preferences' },
        h(
          'div',
          { className: 'tv-peer-header' },
          h(
            'div',
            { className: 'tv-peer-title-group' },
            h('span', { className: 'tv-peer-title' }, '阅读偏好与叙事基调'),
            h(
              'span',
              { className: 'tv-peer-sub' },
              '查看与调整本篇专属叙事方向，或管理在多篇故事中沉淀下来的阅读审美'
            )
          ),
          h(
            'div',
            { className: 'tv-tab-group' },
            [
              { id: 'direction', label: '本篇故事基调' },
              { id: 'longterm', label: '阅读偏好' },
            ].map(function (t) {
              return h(
                'button',
                {
                  key: t.id,
                  type: 'button',
                  className: 'tv-chip' + (tab === t.id ? ' tv-chip-active' : ''),
                  onClick: function () {
                    setTab(t.id);
                  },
                },
                t.label
              );
            })
          )
        ),
        tab === 'direction'
          ? h(
              'div',
              { className: 'tv-codex-detail' },
              h(
                'div',
                { className: 'tv-longtext-box' },
                renderMarkdownOrText(worldFiles['DIRECTION.md'])
              ),
              activeGame
                ? h(
                    'div',
                    { className: 'tv-pref-box' },
                    h(
                      'div',
                      { className: 'tv-field-label' },
                      '调整本篇故事的节奏或文风要求（仅对当前故事生效，不影响阅读偏好）'
                    ),
                    h('textarea', {
                      className: 'tv-textarea',
                      placeholder: '选填：明确提出你想在本篇尝试的叙事节奏、冲突烈度或文风要求……',
                      value: directionNote,
                      onChange: function (e) {
                        setDirectionNote(e.target.value);
                      },
                    }),
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'flex-end' } },
                      renderActionButton(
                        busy ? '保存中…' : '应用到本篇故事',
                        handleAddDirectionNote,
                        'primary',
                        busy || !directionNote.trim()
                      )
                    )
                  )
                : null
            )
          : h(
              'div',
              { className: 'tv-codex-detail' },
              h('div', { className: 'tv-longtext-box' }, renderMarkdownOrText(longTermMarkdown)),
              activeGame
                ? h(
                    'div',
                    { className: 'tv-pref-box' },
                    h(
                      'div',
                      { className: 'tv-field-label' },
                      '补充或修正长期阅读偏好（可选）'
                    ),
                    h('textarea', {
                      className: 'tv-textarea',
                      placeholder: '选填：明确提出你希望在本篇积累、以后可继承的偏好的文笔风格、人物塑造或叙事习惯……',
                      value: longTermNote,
                      onChange: function (e) {
                        setLongTermNote(e.target.value);
                      },
                    }),
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'flex-end' } },
                      renderActionButton(
                        busy ? '保存中…' : '更新阅读偏好',
                        handleAddLongTermNote,
                        'primary',
                        busy || !longTermNote.trim()
                      )
                    )
                  )
                : null
            )
      );
    }

    // ============================================================================
    // Left Sidebar Menu Action (`sidebar.panellist` + `main` id: 'tarven-new-story'): 开启新篇
    // Clicking "开启新篇" in the left sidebar immediately starts a new Co-Creation session
    // in DSH native Chat and returns focus to the conversation view.
    // ============================================================================
    function TarvenNewStoryLauncherPanel() {
      var launched = useRef(false);
      var games = useState(null), selected = useState(''), busy = useState(false), error = useState('');
      function close() { if (layoutRef) layoutRef.selectPanel(null); }
      function start(source) {
        busy[1](true); error[1]('');
        return triggerStartNewStorySession(source || undefined).then(close).catch(function(e) {
          error[1](e.message || '创建失败，请重试');
        }).finally(function() { busy[1](false); });
      }
      useEffect(function() {
        if (launched.current) return;
        launched.current = true;
        remoteCall('/games/list', {}).then(function(items) {
          games[1](items);
          if (!items.length) start();
        }).catch(function(e) { error[1](e.message); });
      }, []);
      var body = h('div', {className:'tv-peer-tab-view'},
        h('p', null, '可继承一个故事的阅读偏好，之后各篇独立积累。'),
        h('select', {className:'tv-input', value:selected[0], disabled:busy[0], onChange:function(e){selected[1](e.target.value);}},
          h('option',{value:''},'不继承'), (games[0] || []).map(function(g){return h('option',{key:g.gameId,value:g.gameId},g.title + ' · ' + new Date(g.createdAt).toLocaleString());})),
        error[0] ? h('p',{role:'alert'},error[0]) : null,
        renderActionButton('取消',close,'ghost',busy[0]),
        renderActionButton(busy[0] ? '正在创建…' : '开启新篇',function(){start(selected[0]);},'primary',busy[0] || !games[0]));
      return Modal && games[0] && games[0].length ? h(Modal,{open:true,title:'开启新篇',onClose:function(){if(!busy[0])close();}},body) : body;
    }

    // ============================================================================
    // Simple Modal (Allowed by AGENTS.md): 单段 情节感受 / 文笔感受
    // Always includes an optional input box (`optional 输入框`) for explicit feedback.
    // ============================================================================
    function TurnFeedbackModalContent(props) {
      var state = props.state;
      var payload = props.payload || {};
      var activeGame = state && state.game;
      var checkpoints = (state && state.checkpoints) || [];
      var latestCp = checkpoints[checkpoints.length - 1];
      var targetType = payload.targetType === 'writing_chunk' ? 'writing_chunk' : 'plot_turn';

      var _stance = useState(null);
      var stance = _stance[0];
      var setStance = _stance[1];

      var _freeText = useState('');
      var freeText = _freeText[0];
      var setFreeText = _freeText[1];

      var _busy = useState(false);
      var busy = _busy[0];
      var setBusy = _busy[1];

      var canSubmit = Boolean(stance || freeText.trim());

      function handleSave() {
        if (!activeGame || !canSubmit) return;
        var effectivePolarity = stance || 'dislike';
        setBusy(true);
        postTarven('/feedback', {
          gameId: activeGame.gameId,
          uiEntry: targetType === 'plot_turn' ? 'message_plot' : 'message_writing',
          target: {
            type: 'story_message',
            id: (latestCp && latestCp.assistantMessageId) || 'turn-latest',
          },
          polarity: effectivePolarity,
          freeText: freeText.trim() || '',
        })
          .then(function () {
            showToast(
              targetType === 'plot_turn'
                ? '已记下你对这一幕剧情走向的感受'
                : '已记下你对这一段文笔叙事的感受',
              'success'
            );
            sharedStore.closeModal();
            return sharedStore.refresh(activeGame.gameId);
          })
          .catch(function (error) { showToast(error.message || '提交失败，请重试', 'error'); })
          .finally(function () {
            setBusy(false);
          });
      }

      return h(
        'div',
        { className: 'tv-modal-body' },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h(
            'div',
            { className: 'tv-field-label' },
            targetType === 'plot_turn'
              ? '这一幕的剧情推进与悬念转折感觉如何？'
              : '这一段的文笔质感、节奏与描写方式感觉如何？'
          ),
          h(
            'div',
            { className: 'tv-tab-group' },
            [
              { id: 'like', label: '很吸引我' },
              { id: 'dislike', label: '不太喜欢' },
              { id: 'uninterested', label: '略显平淡' },
            ].map(function (opt) {
              return h(
                'button',
                {
                  key: opt.id,
                  type: 'button',
                  className: 'tv-chip' + (stance === opt.id ? ' tv-chip-active' : ''),
                  onClick: function () {
                    setStance(opt.id);
                  },
                },
                opt.label
              );
            })
          )
        ),
        h(
          'div',
          { className: 'tv-progressive-layer' },
          h(
            'div',
            { className: 'tv-field-label' },
            '补充感受或改进要求（可选）'
          ),
          h('textarea', {
            className: 'tv-textarea',
            'data-testid':
              targetType === 'plot_turn'
                ? 'tarven-plot-optional-input'
                : 'tarven-writing-optional-input',
            placeholder:
              targetType === 'plot_turn'
                ? '选填：必要时可在此明确提出你对情节节奏、人物行动或冲突方向的感受与改进要求……'
                : '选填：必要时可在此明确提出你对文笔风格、描写细节或叙事语调的感受与改进要求……',
            value: freeText,
            onChange: function (e) {
              setFreeText(e.target.value);
            },
          }),
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
            renderActionButton(
              '取消',
              function () {
                sharedStore.closeModal();
              },
              'ghost',
              busy
            ),
            renderActionButton(
              busy ? '记录中…' : '记录感受',
              handleSave,
              'primary',
              busy || !canSubmit
            )
          )
        )
      );
    }

    // ============================================================================
    // Quiet 36px Native DSH Dock Bar (`conversation.input.dock`)
    // Only displays current story/act status and the "开启第一幕" transition button.
    // All major views (`设定集`, `故事脉络`, `阅读偏好`) live in the top peer tabs,
    // and `开启新篇` lives in the left sidebar menu bar.
    // ============================================================================
    function TarvenQuietDockBar(props) {
      return h(TarvenRootDockBar, props);
    }

    function TarvenRootDockBar(props) {
      var currentSessionId =
        (props && props.sessionId) ||
        (props && props.session && (props.session.sessionId || props.session.id));
      var isBlankSession = Boolean(props && props.session && props.session.blank);
      if (props && (props.inputActions || props.actions)) {
        var act = props.inputActions || props.actions;
        latestInputActions = act;
        if (currentSessionId) {
          inputActionsBySession[currentSessionId] = act;
        }
      }
      if (currentSessionId) {
        currentDshSessionId = currentSessionId;
        currentDshSessionIsBlank = isBlankSession;
        activateSessionTabs(currentSessionId);
      }

      var _snap = useState({ state: sharedStore.state, activeModal: sharedStore.activeModal });
      var snap = _snap[0];
      var setSnap = _snap[1];

      var _busy = useState(false);
      var busy = _busy[0];
      var setBusy = _busy[1];
      var _actionError = useState(''), actionError = _actionError[0], setActionError = _actionError[1];

      useEffect(
        function () {
          ensureStylesInjected();
          var unsub = sharedStore.subscribe(setSnap);
          sharedStore.refresh(
            currentSessionId ? sessionGameMap[currentSessionId] : undefined,
            currentSessionId,
            isBlankSession
          );
          var timer = setInterval(function () {
            sharedStore.refresh(
              currentSessionId ? sessionGameMap[currentSessionId] : undefined,
              currentSessionId,
              isBlankSession
            );
          }, 2000);
          return function () {
            unsub();
            clearInterval(timer);
          };
        },
        [currentSessionId, isBlankSession]
      );

      var state = snap.state && snap.state.game &&
        sessionGameMap[currentSessionId] === snap.state.game.gameId ? snap.state : null;
      var activeModal = snap.activeModal;
      var activeGame = state && state.game;
      var games = (state && state.games) || [];
      var checkpoints = (state && state.checkpoints) || [];
      var latestTurnNum =
        checkpoints.length > 0 ? checkpoints[checkpoints.length - 1].turnNumber : 1;

      var isCoCreating = Boolean(activeGame && activeGame.coCreation &&
        activeGame.coCreation.coCreationSessionId === currentSessionId);
      var mainChapter = state && (state.chapters || []).filter(function(c) { return c.kind === 'mainline'; }).slice(-1)[0];
      var hasStorySession = Boolean(mainChapter && mainChapter.sessionId);

      function handleFinishCoCreationAndOpenActOne() {
        if (busy || !activeGame || !isCoCreating) return;
        setBusy(true);
        postTarven('/games/confirm-co-creation', { gameId: activeGame.gameId })
          .then(function (res) {
            var finalGame = (res && res.game) || activeGame;
            var finalGameId = finalGame && finalGame.gameId;
            // Re-read the saved chapter on an explicit click; revisiting the guide must not create another Story.
            return remoteCall('/state', { dshSessionId: currentSessionId }).then(function (latest) {
              var chapter = latest && (latest.chapters || []).filter(function(c) { return c.kind === 'mainline'; }).slice(-1)[0];
              if (chapter && chapter.sessionId) {
                return openStorySession({ dshSessionId: chapter.sessionId }, finalGameId);
              }
              return openFreshNativeDshChatSession('请开启第一幕。', finalGameId);
            });
          })
          .catch(function () {
            showToast('开启第一幕未成功，请重试', 'error');
          })
          .finally(function () {
            setBusy(false);
          });
      }

      var chapter = state && state.chapter;
      var nextMainChapter = chapter && state && (state.chapters || []).find(function(c) {
        return c.kind === 'mainline' && c.number === chapter.number + 1;
      });
      function handleNextMainlineChapter() {
        if (busy || !activeGame || !chapter) return;
        setActionError('');
        setBusy(true);
        return launchMainlineChapter(activeGame.workspaceId, chapter.id).catch(function(e) {
          setActionError(e.message || '未能开启下一主线章节，请重试。');
        }).finally(function() { setBusy(false); });
      }
      var isSummary = chapter && chapter.summarySessionId === currentSessionId;
      function chapterAction(route, body) {
        if (busy) return;
        setActionError('');
        setBusy(true);
        return remoteCall(route,Object.assign({dshSessionId:currentSessionId},body || {})).then(function(result) {
          if (result.childSessionId) uiWorkspaceRef.openSession(result);
          else if (result.sessionId) uiWorkspaceRef.openSession(result.sessionId);
          return sharedStore.refresh();
        }).catch(function(e){
          console.error('Tarven chapter action failed', e);
          setActionError(route === '/chapters/end' ? '未能开启章节整理，请检查服务状态后重试。' : '操作未完成，请稍后重试。');
        }).finally(function(){setBusy(false);});
      }
      var modalTitle = '';
      var modalBody = null;
      if (activeModal && activeModal.kind === 'turn_feedback') {
        modalTitle =
          activeModal.payload && activeModal.payload.targetType === 'writing_chunk'
            ? '文笔感受'
            : '情节感受';
        modalBody = h(TurnFeedbackModalContent, {
          state: state,
          payload: activeModal.payload,
        });
      }

      return h(
        'div',
        { className: 'tv-dock-wrap' },
        h(
          'div',
          { className: 'tv-dock-bar' },
          h(
            'div',
            { className: 'tv-dock-left' },
            h(
              'span',
              { className: 'tv-dock-icon' },
              IconSparkleRegular ? h(IconSparkleRegular, { width: 15, height: 15 }) : '✦'
            ),
            h(
              'span',
              { className: 'tv-dock-title' },
              activeGame && activeGame.title && activeGame.title !== '待定新篇'
                ? '《' + activeGame.title + '》'
                : '开篇共创'
            ),
            !isCoCreating && activeGame
              ? h(
                  'span',
                  { className: 'tv-dock-meta' },
                  '第 ' + String(Math.max(1, latestTurnNum)) + ' 幕'
                )
              : h('span', { className: 'tv-dock-meta' }, '共创引导会话')
          ),
          h(
            'div',
            { className: 'tv-dock-actions' },
            chapter && chapter.kind === 'mainline' && chapter.status === 'archived'
              ? renderActionButton(busy ? '正在进入…' : nextMainChapter ? '进入下一个主线章节' : '开启新主线章节', handleNextMainlineChapter, 'primary', busy)
              : null,
            chapter && chapter.status !== 'archived' ? (isSummary
              ? h('div',null,
                renderActionButton('确认归档',function(){chapterAction('/chapters/confirm',{version:state.summary && state.summary.version});},'primary',busy || !state.summary || !state.summary.ready),
                renderActionButton('返回正文',function(){chapterAction('/chapters/cancel');},'secondary',busy))
              : renderActionButton(busy ? '正在开启整理…' : chapter.summarySessionId ? '继续整理章节' : '结束章节',function(){chapterAction('/chapters/end');},'primary',busy)) : null,
            isCoCreating && activeGame
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'tv-dock-btn tv-dock-btn-primary',
                    disabled: busy,
                    onClick: handleFinishCoCreationAndOpenActOne,
                  },
                  h('span', null, busy ? '正在开启…' : hasStorySession ? '进入故事' : '开启第一幕')
                )
              : null
          )
        ),
        actionError ? h('p', {role:'alert',className:'tv-dock-error'}, actionError) : null,
        activeModal && modalBody && Modal
          ? h(
              Modal,
              {
                open: true,
                title: modalTitle,
                size: 'md',
                onClose: function () {
                  sharedStore.closeModal();
                },
              },
              modalBody
            )
          : null
      );
    }

    // ============================================================================
    // Quiet Assistant Message Actions (`conversation.chat.assistant-actions`)
    // ============================================================================
    function TarvenAssistantMessageActions(props) {
      var state = useSharedTarvenState().state;
      var _reason = useState(''), reason = _reason[0], setReason = _reason[1];
      var _domain = useState('plot'), domain = _domain[0], setDomain = _domain[1];
      var _regenerate = useState(false), regenerateOpen = _regenerate[0], setRegenerateOpen = _regenerate[1];
      var _busy = useState(false), busy = _busy[0], setBusy = _busy[1];
      var _error = useState(''), error = _error[0], setError = _error[1];
      var cp = state && (state.checkpoints || []).slice(-1)[0];
      var last = cp && props && props.messageId === cp.assistantMessageId && state.chapter && state.chapter.status === 'playing' && !state.chapter.summarySessionId;
      function edit(action) {
        if (busy || !last) return;
        var sessionId = currentDshSessionId;
        setBusy(true); setError('');
        remoteCall('/session/edit',{dshSessionId:sessionId,action:action,expectedMessageId:props.messageId,domain:domain,reason:reason}).then(function(r){
          if(action === 'undo' && inputActionsBySession[sessionId]) inputActionsBySession[sessionId].setDraft(r.draft);
          setRegenerateOpen(false);
          return sharedStore.refresh(undefined, sessionId);
        }).catch(function(e){
          if (action === 'regenerate') setError(e.message);
          else showToast(e.message,'error');
        }).finally(function(){setBusy(false);});
      }
      useEffect(function () {
        ensureStylesInjected();
      }, []);

      return h(
        'div',
        { className: 'tv-msg-actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'tv-msg-btn',
            onClick: function () {
              sharedStore.openModal('turn_feedback', { targetType: 'plot_turn' });
            },
          },
          IconLikeOutlineRegular ? h(IconLikeOutlineRegular, { width: 14, height: 14 }) : null,
          h('span', null, '情节感受')
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'tv-msg-btn',
            onClick: function () {
              sharedStore.openModal('turn_feedback', { targetType: 'writing_chunk' });
            },
          },
          IconListPenOutlineRegular ? h(IconListPenOutlineRegular, { width: 14, height: 14 }) : null,
          h('span', null, '文笔感受')
        ),
        last ? h(Button || 'button', {
          type: 'button', variant: 'ghost', size: 'sm', className: 'tv-msg-btn',
          disabled: busy, onClick: function(){edit('undo');}
        }, busy && !regenerateOpen ? '正在撤回…' : '撤回上一次操作') : null,
        last ? h(Button || 'button', {
          type: 'button', variant: 'ghost', size: 'sm', className: 'tv-msg-btn',
          disabled: busy, 'aria-haspopup': 'dialog',
          onClick: function(){setError('');setRegenerateOpen(true);}
        }, '按反馈重新生成') : null,
        regenerateOpen && last && Modal ? h(Modal, {
          open: true, title: '按反馈重新生成', closeLabel: '关闭',
          onClose: function(){if (!busy) setRegenerateOpen(false);},
          footer: h(React.Fragment, null,
            renderActionButton('取消',function(){setRegenerateOpen(false);},'ghost',busy),
            renderActionButton(busy ? '正在重新生成…' : '重新生成',function(){edit('regenerate');},'primary',busy))
        }, h('div', {className:'tv-modal-body'},
          h('label', {style:{display:'flex',flexDirection:'column',gap:4}}, h('span',{className:'tv-field-label'},'反馈领域'),
            h('select',{className:'tv-input',value:domain,disabled:busy,'data-modal-autofocus':true,
              onChange:function(e){setDomain(e.target.value);}},
              Object.entries({plot:'情节',writing:'文笔',character:'人物',scene:'场景',world:'世界设定'}).map(function(p){return h('option',{key:p[0],value:p[0]},p[1]);}))),
          h('label', {style:{display:'flex',flexDirection:'column',gap:4}}, h('span',{className:'tv-field-label'},'改进要求（可选）'),
            h('textarea',{className:'tv-textarea',rows:3,value:reason,disabled:busy,
              placeholder:'选填：希望怎样改进这次回复',onChange:function(e){setReason(e.target.value);}})),
          error ? h('p',{role:'alert'},error) : null)) : null
      );
    }

    var characterTurns = {
      kind: 'tarven-characters',
      match: function (event) {
        if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' };
        if (event.type === 'tool/call' || event.type === 'tool/result') return { id: String(event.data.turn), role: 'update' };
        return null;
      },
      start: function (_context, match) { return { turn: match.event.data.turn, calls: {}, cards: [] }; },
      update: function (context, match) {
        var state = context.state, event = match.event;
        if (event.type === 'tool/call') { var calls = Object.assign({}, state.calls); calls[String(event.data.callId)] = event.data.name; return Object.assign({}, state, { calls: calls }); }
        var message = event.data.message;
        if (!message || message.isError || state.calls[String(message.source.callId)] !== 'design_character') return state;
        try {
          var out = JSON.parse(message.content.filter(function (c) { return c.type === 'text'; }).map(function (c) { return c.text; }).join(''));
          if (!out.template || !out.characterId) return state;
          if (state.cards.some(function(c) { return c.characterId === out.characterId; })) return state;
          return Object.assign({}, state, { cards: state.cards.concat([out]) });
        } catch (_) { return state; }
      },
      buildLocationData: function (context, scope) { return scope === 'turn' && context.state ? { kind: 'turn', turn: context.state.turn, key: 'tarven-characters', value: context.state.cards } : null; }
    };
    function CharacterTurnCards(props) {
      var cards = props.turn.data.get('tarven-characters') || [];
      return cards.length ? h('div', { style: { display: 'grid', gap: 12, marginTop: 16 } }, cards.map(function(card) {
        var t = card.template;
        return h('article', { key: card.characterId, className: 'tv-longtext-box' },
          h('strong', null, t.suggestedName), h('div', null, '性别：' + t.gender),
          h('p', null, '身份：' + t.identity), h('p', null, '外貌：' + t.appearance), h('p', null, '性格：' + t.personality),
          h(Button || 'button', { onClick: function () { requestedCharacterId = card.characterId; sharedStore.notify(); switchToConversationTab('设定集'); } }, '查看人物档案'));
      })) : null;
    }

    var reviewState = {}, reviewListeners = [], reviewPublisher = null, reviewSeats = {};
    function reviewNotify() { reviewListeners.forEach(function(fn) { fn(); }); }
    function refreshReviews(sessionId) {
      return remoteCall('/consultations/state', { dshSessionId: sessionId }).then(function(rows) {
        reviewState[sessionId] = rows;
        var pending = rows.find(function(r) { return r.status === 'pending' || r.status === 'failed'; });
        var key = pending && pending.id + ':' + pending.version;
        var seat = reviewSeats[sessionId];
        if (seat && seat.key !== key) { seat.remove(); delete reviewSeats[sessionId]; }
        if (pending && !reviewSeats[sessionId] && reviewPublisher) {
          reviewSeats[sessionId] = { key: key, remove: reviewPublisher({ key: key, kind: 'tarven-review', sessionId: sessionId, reviewId: pending.id }, function() { return Promise.resolve(); }) };
        }
        reviewNotify();
      });
    }
    function useReviews(sessionId) {
      var tick = useState(0), setTick = tick[1];
      useEffect(function() {
        var update = function() { setTick(function(n) { return n + 1; }); };
        reviewListeners.push(update);
        return function() { reviewListeners = reviewListeners.filter(function(fn) { return fn !== update; }); };
      }, []);
      return reviewState[sessionId] || [];
    }
    function reviewTitle(tool) { return tool === 'design_character' ? '人物构思' : '场景构思'; }
    function reviewBody(tool, output) {
      if (!output) return null;
      var fields = tool === 'design_character' ? output.template : output.sceneTemplate;
      var names = { structure:'结构', suggestedName:'姓名', gender:'性别', identity:'身份', appearance:'外貌', personality:'性格与背景', atmosphere:'氛围' };
      return h('div', { style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere'} },output.scene ? h('p',null,output.scene.name+' · 所属空间：'+(output.parentSceneName || '顶层空间')+' · 归属：'+output.scene.owner+' · 接受后进入此处'):null, Object.keys(names).filter(function(k) { return fields && fields[k]; }).map(function(k) {
        return h('section', {key:k}, h('strong',null,names[k]), h('p',null,Array.isArray(fields[k]) ? fields[k].join('\n') : fields[k]));
      }));
    }
    function ConsultationCard(props) {
      var rows = useReviews(props.sessionId);
      var r = rows.find(function(row) { return row.callId === props.callId; });
      useEffect(function() { refreshReviews(props.sessionId).catch(function() {}); }, [props.sessionId, props.callId]);
      if (!r) {
        var output;
        try { output = JSON.parse(props.block.content.filter(function(c){return c.type==='text';}).map(function(c){return c.text;}).join('')); } catch (_) {}
        return h('article',{className:'tv-longtext-box'},h('strong',null,reviewTitle(props.toolName)),output ? reviewBody(props.toolName,output) : h('p',null,props.phase === 'result' ? '构思已结束' : '正在构思…'));
      }
      var labels = {generating:'正在构思…',pending:'等待确认',accepted:'已接受',rejected:'已拒绝',cancelled:'已中断',failed:'生成失败'};
      return h('article',{className:'tv-longtext-box'},h('strong',null,reviewTitle(r.tool)),h('p',null,labels[r.status]),reviewBody(r.tool,r.output),
        r.error ? h('p',{role:'alert'},r.error) : null,
        r.history.filter(function(v){return v.action==='retry';}).map(function(v){return h('details',{key:v.version},h('summary',null,'先前构思（已替换）'),reviewBody(r.tool,v.output));}));
    }
    function ConsultationComposer(props) {
      var sessionId = props.sessionId;
      var rows = useReviews(sessionId);
      var r = rows.find(function(row) { return row.status === 'pending' || row.status === 'failed'; });
      var pref = useState(''), busyState=useState(false), errorState=useState('');
      var busy=busyState[0] || Boolean(r && r.processingPreference);
      useEffect(function(){pref[1]('');errorState[1]('');},[r && r.id,r && r.version]);
      if (!r) return null;
      function decide(action) {
        if (busy) return;
        busyState[1](true); errorState[1]('');
        remoteCall('/consultations/decide',{dshSessionId:sessionId,id:r.id,version:r.version,action:action,preference:pref[0]})
          .then(function(){return refreshReviews(sessionId);}).then(function(){return sharedStore.refresh(undefined,sessionId);}).catch(function(e){errorState[1](e.message);}).finally(function(){busyState[1](false);});
      }
      return h('div',{className:'tv-longtext-box'},h('strong',null,reviewTitle(r.tool)+' · 请确认'),
        h('label',null,'偏好或改进要求（可选）',h('textarea',{className:'tv-textarea',rows:3,value:pref[0],disabled:busy,placeholder:'选填；会纳入长期阅读偏好',onChange:function(e){pref[1](e.target.value);}})),
        h('div',{style:{display:'flex',gap:8}},
          renderActionButton('接受',function(){decide('accept');},'primary',busy || r.status!=='pending'),
          renderActionButton(busy ? '正在处理…' : '重试',function(){decide('retry');},'ghost',busy),
          renderActionButton('拒绝',function(){decide('reject');},'ghost',busy)),
        errorState[0] ? h('p',{role:'alert'},errorState[0]) : null);
    }
    function installConsultationReviews(ctx) {
      if (ctx.uiSession) reviewPublisher = ctx.uiSession.registerPendingInteraction(function(){return 1;});
      ['consult_scene','design_character'].forEach(function(tool){
        registerSlotCompat(ctx,'tool.call.toolview',{name:'tool.call.toolview',key:tool},ConsultationCard);
      });
      registerSlotCompat(ctx,'conversation.composer',{name:'conversation.composer',select:function(owner){return owner.pendingInteraction && owner.pendingInteraction.kind==='tarven-review' ? owner.pendingInteraction : null;}},ConsultationComposer);
      ctx.effect(function(){
        var timer=setInterval(function(){if(currentDshSessionId) refreshReviews(currentDshSessionId).catch(function(){});},1000);
        return function(){clearInterval(timer);Object.keys(reviewSeats).forEach(function(id){reviewSeats[id].remove();});reviewSeats={};};
      });
    }

    function registerSlotCompat(ctx, slotName, spec, component) {
      if (typeof ctx.slots.inject === 'function') {
        ctx.slots.inject(slotName, function () {
          return component ? ctx.slots.register(spec, component) : ctx.slots.register(spec);
        });
      } else {
        if (component) {
          ctx.slots.register(spec, component);
        } else {
          ctx.slots.register(spec);
        }
      }
    }

    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem('dsh.welcome-notice-dismissed', '1');
        window.localStorage.setItem('dsh.desktop-onboarding-dismissed', '1');
      }
    } catch (e) {}

    var modelRoles = [
      ['coCreation', '开篇共创 Agent'], ['story', '故事正文 Agent'],
      ['archive', '章节整理 SubAgent'], ['character', '人物设计 SubAgent'],
      ['scene', '场景构思 SubAgent'],
      ['characterObserver', '人物偏好分析 Agent'], ['plotObserver', '情节偏好分析 Agent'],
      ['worldObserver', '世界偏好分析 Agent'], ['sceneObserver', '场景偏好分析 Agent'],
      ['writingObserver', '文笔偏好分析 Agent']
    ];

    function ModelSettings(props) {
      var scope = props.scope;
      var snapshotState = useState(scope.getSnapshot()), snapshot = snapshotState[0];
      var draftState = useState({}), draft = draftState[0];
      var savingState = useState(false), saving = savingState[0];
      var failedState = useState(false), failed = failedState[0];
      var savedState = useState(false), saved = savedState[0];
      var revision = useRef(undefined);
      var catalogState = useState({ status: 'loading', value: null }), catalog = catalogState[0];
      var openState = useState(null), openRole = openState[0];
      var requestGeneration = useRef(0);
      async function loadCatalog() {
        var generation = ++requestGeneration.current;
        catalogState[1](function (previous) { return { status: 'loading', value: previous.value }; });
        try {
          var response = await props.loadCatalog();
          if (generation !== requestGeneration.current) return;
          if (!response.ok) throw new Error('模型列表读取失败');
          catalogState[1]({ status: 'ready', value: response.value });
        } catch (error) {
          if (generation === requestGeneration.current) catalogState[1](function (previous) { return { status: 'error', value: previous.value }; });
        }
      }
      useEffect(function () { void loadCatalog(); return function () { requestGeneration.current++; }; }, [props.loadCatalog]);
      useEffect(function () { return scope.subscribe(function () { snapshotState[1](scope.getSnapshot()); }); }, [scope]);
      function choose(role, selection) {
        if (revision.current === undefined) revision.current = snapshot.revision;
        draftState[1](function (previous) { return Object.assign({}, previous, {
          [role + '.provider']: selection ? selection.provider : '',
          [role + '.model']: selection ? selection.model : ''
        }); });
        failedState[1](false); savedState[1](false); openState[1](null);
      }
      async function save() {
        if (saving || !snapshot.writable || !Object.keys(draft).length) return;
        savingState[1](true); failedState[1](false); savedState[1](false);
        try {
          var ops = Object.keys(draft).map(function (key) {
            var parts = key.split('.'), value = draft[key].trim();
            return value ? { op: 'set', path: ['models'].concat(parts), value: value }
              : { op: 'unset', path: ['models'].concat(parts) };
          });
          var accepted = await scope.mutate(ops, revision.current);
          if (accepted) { draftState[1]({}); revision.current = undefined; savedState[1](true); }
          else failedState[1](true);
        } catch (error) { failedState[1](true); }
        finally { savingState[1](false); }
      }
      var models = snapshot.value && snapshot.value.models || {};
      return h(Primitives.SettingsForm, {
        labels: { unavailable: snapshot.status === 'loading' ? '正在加载模型配置…' : '模型配置暂不可用，请确认 Tarven 插件已启用。',
          readOnly: '当前配置只读。', saveFailed: '保存失败，配置可能已被其他页面修改。请重新打开本页后重试。', save: '保存模型配置', saving: '正在保存…' },
        state: { available: snapshot.status === 'ready', writable: snapshot.writable,
          dirty: Object.keys(draft).length > 0, invalid: !snapshot.writable, saving: saving, failed: failed },
        onSave: save, onDiscard: function () {}
      }, h('p', { style: { color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.65 } },
        '从已配置供应商的模型列表中，为每个角色选择模型。沿用默认时，共创与正文使用当前会话模型，SubAgent 使用父会话模型，偏好分析使用父会话模型。保存后从下一轮对话或下次调用生效。'),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
        h(Primitives.Button, { variant: 'outline', size: 'sm', disabled: catalog.status === 'loading', onClick: loadCatalog }, catalog.status === 'loading' ? '正在读取模型…' : '刷新模型列表'),
        catalog.status === 'error' ? h('span', { role: 'alert' }, '模型列表加载失败，请重试。') : null,
        catalog.status === 'ready' && !catalog.value.groups.length ? h('span', { role: 'status' }, '暂无可用模型，请先在 DSH 中配置供应商。') : null),
      catalog.value && catalog.value.failures && catalog.value.failures.length ? h('p', { role: 'status' },
        '以下供应商的模型暂时无法读取：' + catalog.value.failures.map(function (failure) { return failure.name; }).join('、') + '。其他供应商仍可选择。') : null,
      modelRoles.map(function (role) {
        var stored = models[role[0]] || {};
        var pending = Object.prototype.hasOwnProperty.call(draft, role[0] + '.provider');
        var route = pending ? { provider: draft[role[0] + '.provider'], model: draft[role[0] + '.model'] } : stored;
        var inherited = !route.provider && !route.model;
        var defaults = catalog.value && catalog.value.default || {};
        var provider = route.provider || defaults.provider, model = route.model || defaults.model;
        var groups = catalog.value && catalog.value.groups || [];
        var group = groups.find(function (entry) { return entry.id === provider; });
        var available = group && group.models.find(function (entry) { return entry.id === model; });
        var caption = inherited ? '沿用默认' : available ? group.name + ' / ' + available.name
          : (route.provider ? route.provider + ' / ' : '') + (route.model || '沿用模型') + (catalog.status === 'ready' ? '（当前不可用）' : '');
        var items = [{ id: 'inherit', label: '沿用默认' }];
        groups.forEach(function (entry) {
          items.push({ type: 'label', id: 'provider-' + entry.id, text: entry.name });
          entry.models.forEach(function (candidate) {
            items.push({ id: JSON.stringify([entry.id, candidate.id]), label: candidate.name });
          });
        });
        return h('section', { key: role[0], style: { display: 'grid', gap: 10, padding: '16px 0', borderBottom: '1px solid var(--dsw-alias-border-l1)' } },
          h('h3', { id: 'tarven-model-label-' + role[0], style: { margin: 0, fontSize: 'var(--dsw-font-size-title-sm, 15px)' } }, role[1]),
          h(Primitives.Menu, {
            open: openRole === role[0], portal: true, minWidthFromAnchor: true,
            items: items, selectedId: inherited ? 'inherit' : JSON.stringify([provider, model]),
            onClose: function () { openState[1](null); },
            onSelect: function (id) {
              if (id === 'inherit') { choose(role[0], null); return; }
              groups.some(function (entry) { return entry.models.some(function (candidate) {
                if (id !== JSON.stringify([entry.id, candidate.id])) return false;
                choose(role[0], { provider: entry.id, model: candidate.id }); return true;
              }); });
            },
            anchor: h(Primitives.Button, {
              id: 'tarven-model-' + role[0], variant: 'outline',
              'aria-labelledby': 'tarven-model-label-' + role[0] + ' tarven-model-' + role[0],
              'aria-haspopup': 'menu', 'aria-expanded': openRole === role[0],
              disabled: !snapshot.writable || saving,
              onClick: function () { openState[1](openRole === role[0] ? null : role[0]); },
              style: { maxWidth: '100%', justifyContent: 'space-between' }
            }, caption, h(Primitives.IconChevronDownOutlineRegular, { size: 16 }))
          }));
      }), saved ? h('p', { role: 'status' }, '模型配置已保存。') : null);
    }

    function installModelSettings(ctx) {
      if (!ctx.configForms) return;
      var scope = ctx.configForms.get('dsh-tarven-plugin');
      var loadCatalog = function () { return ctx.remote.session.modelCatalog(); };
      var component = function (props) {
        if (props.view === 'summary') return '分别配置共创、故事、构思、整理与偏好分析使用的模型。';
        return h(ModelSettings, { scope: scope, loadCatalog: loadCatalog });
      };
      registerSlotCompat(ctx, 'plugins.bundle.config', {
        name: 'plugins.bundle.config', key: 'dsh-tarven-plugin'
      }, component);
      registerSlotCompat(ctx, 'plugins.row.config', {
        name: 'plugins.row.config', key: 'dsh-tarven-plugin#dsh-tarven-plugin'
      }, component);
    }

    async function apply(ctx) {
      await ctx.remote.$mount(require('dsh-tarven-plugin/remote').default);
      // A mounted Remote namespace is a separate Cordis dependency.
      // Capturing ctx.remote from the outer scope does not grant access to it.
      await ctx.inject(['remote.tarven'], applyUi);
      await ctx.inject(['configForms', 'remote.session'], installModelSettings);
    }

    function applyUi(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return;

      ctx.uiConversation.events.register(characterTurns);
      installConsultationReviews(ctx);
      remoteRef = ctx.remote;
      uiConversationRef = ctx.uiConversation || null;
      layoutRef = ctx.layout || null;
      sessionsRef = ctx.sessions || null;
      workspacesRef = ctx.workspaces || null;
      uiWorkspaceRef = ctx.uiWorkspace || null;

      if (
        uiConversationRef &&
        uiConversationRef.views &&
        typeof uiConversationRef.views.register === 'function'
      ) {
        try {
          uiConversationRef.views.register({
            target: 'tarven-shell-active',
            isActive: function () {
              return true;
            },
            create: function () {
              return {
                empty: true,
                replace: function () {
                  return true;
                },
                apply: function () {
                  return true;
                },
              };
            },
          });
        } catch (e) {}
      }

      registerSlotCompat(ctx,'main',{name:'main',key:'tarven-chapter-setup'},TarvenChapterSetup);
      var workspaceGames = [];
      var menuListeners = [];
      var menuSource = {getSnapshot:function(){return workspaceGames;},subscribe:function(fn){menuListeners.push(fn);return function(){menuListeners=menuListeners.filter(function(x){return x!==fn;});};}};
      function refreshWorkspaceGames() { remoteCall('/workspace/games',{}).then(function(g){workspaceGames=g;menuListeners.forEach(function(fn){fn();});}).catch(function(e){console.error(e);}); }
      refreshWorkspaceGames();
      ctx.effect(function(){var timer=setInterval(refreshWorkspaceGames,2000);return function(){clearInterval(timer);};});
      ctx.effect(function(){return ctx.contextMenus.register({id:'tarven.chapters',target:'workspace',order:50,
        observe:function(){return [menuSource];},
        resolve:function(target){
          if (!workspaceGames.some(function(g){return g.workspaceId === target.workspaceId;})) return [];
          return [{id:'mainline',label:'开启新主线章节',failureLabel:'未能开启主线章节，请重试。',run:function(){return launchChapter(target.workspaceId,'mainline');}},
            {id:'episode',label:'开启新单元剧',failureLabel:'未能开启单元剧，请重试。',run:function(){return launchChapter(target.workspaceId,'episode');}}];
        }});});
      function launchChapter(workspaceId,kind) {
        var launch = kind === 'mainline' ? launchMainlineChapter(workspaceId) : remoteCall('/workspace/state',{workspaceId:workspaceId}).then(function(state){
          if (!state || !state.game.coCreation.confirmed) throw new Error('请先完成开篇共创');
          if(state.chapters.some(function(c){return c.kind===kind && c.status!=='archived';})) throw new Error('请先结束同类型的上一章');
          sharedStore.state=state;sharedStore.notify();
          chapterSetupState=state;layoutRef.selectPanel('tarven-chapter-setup');
        });
        return launch.catch(function(e){ctx.contextMenus.notify(e.message || '开启章节失败，请重试。',false);});
      }

      // 1. Peer Conversation Tabs (`conversation.view`) alongside Chat (`对话`) & Trajectory (`轨迹`)
      registerSlotCompat(
        ctx,
        'conversation.view',
        {
          name: 'conversation.view',
          id: 'tarven-codex',
          order: 20,
          label: function () {
            return '设定集';
          },
        },
        TarvenCodexTabView
      );

      registerSlotCompat(
        ctx,
        'conversation.view',
        {
          name: 'conversation.view',
          id: 'tarven-timeline',
          order: 30,
          label: function () {
            return '故事脉络';
          },
        },
        TarvenTimelineTabView
      );

      registerSlotCompat(
        ctx,
        'conversation.view',
        {
          name: 'conversation.view',
          id: 'tarven-preferences',
          order: 40,
          label: function () {
            return '阅读偏好';
          },
        },
        TarvenPreferencesTabView
      );

      // 2. Left Sidebar Menu Bar (`sidebar.panellist` + `main`): 开启新篇
      function TarvenNewStorySidebarIcon(iconProps) {
        var sz = (iconProps && iconProps.size) || 16;
        if (IconSparkleRegular) {
          return h(IconSparkleRegular, { width: sz, height: sz, size: sz });
        }
        return h('span', { style: { fontSize: sz + 'px', lineHeight: 1 } }, '✦');
      }

      registerSlotCompat(
        ctx,
        'sidebar.panellist',
        {
          name: 'sidebar.panellist',
          id: 'tarven-new-story',
          order: -10,
          label: function () {
            return '开启新篇';
          },
        },
        TarvenNewStorySidebarIcon
      );

      registerSlotCompat(
        ctx,
        'main',
        {
          name: 'main',
          key: 'tarven-new-story',
        },
        TarvenNewStoryLauncherPanel
      );

      // 3. Quiet Dock Bar & Assistant Message Actions
      registerSlotCompat(
        ctx,
        'conversation.input.dock',
        {
          name: 'conversation.input.dock',
          id: 'tarven-dock',
          order: 15,
          mode: 'append',
        },
        TarvenQuietDockBar
      );

      registerSlotCompat(
        ctx,
        'conversation.chat.assistant-actions',
        {
          name: 'conversation.chat.assistant-actions',
          id: 'tarven-assistant-actions',
          order: 35,
          mode: 'append',
        },
        TarvenAssistantMessageActions
      );
    }

    exports.name = 'dsh-tarven-plugin';
    exports.inject = ['uiSession', 'remote', 'slots', 'uiConversation', 'layout', 'sessions', 'workspaces', 'uiWorkspace', 'contextMenus'];
    exports.apply = apply;
    return module.exports;
  },
});
