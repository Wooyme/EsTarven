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
    var IconBranchOutlineRegular = Primitives.IconBranchOutlineRegular;
    var IconLikeOutlineRegular = Primitives.IconLikeOutlineRegular;
    var IconChevronRightOutlineRegular = Primitives.IconChevronRightOutlineRegular;
    var IconClockOutlineRegular = Primitives.IconClockOutlineRegular;
    var IconListPenOutlineRegular = Primitives.IconListPenOutlineRegular;

    var remoteRef = null;
    var requestedCharacterId = null;
    var routeMethods = {
  "/feedback": "feedback",
  "/entities/upsert": "entitiesUpsert",
  "/rollback": "rollback",
  "/branches/switch": "branchesSwitch",
  "/preference-correction": "preferenceCorrection",
  "/games/co-create/start": "gamesCoCreateStart",
  "/games/co-create/draft": "gamesCoCreateDraft",
  "/state": "state",
  "/bind": "bind",
  "/games/confirm-co-creation": "gamesConfirmCoCreation"
};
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
        '.tv-msg-actions {',
        '  display: inline-flex;',
        '  align-items: center;',
        '  gap: 2px;',
        '  margin-left: 2px;',
        '}',
        '.tv-msg-btn {',
        '  display: inline-flex;',
        '  align-items: center;',
        '  gap: 4px;',
        '  height: 28px;',
        '  padding: 0 8px;',
        '  border: none;',
        '  border-radius: var(--dsw-radius-sm, 8px);',
        '  background: transparent;',
        '  color: var(--dsw-alias-label-tertiary);',
        '  font-size: var(--dsw-font-size-body-xs, 12px);',
        '  cursor: pointer;',
        '  transition: background-color .14s ease, color .14s ease;',
        '}',
        '.tv-msg-btn:hover {',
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

    function resolvePrimaryWorkspaceId() {
      try {
        if (workspacesRef && workspacesRef.list && typeof workspacesRef.list.getSnapshot === 'function') {
          var snap = workspacesRef.list.getSnapshot();
          var items = (snap && snap.items) || [];
          if (items[0] && items[0].workspaceId) {
            return items[0].workspaceId;
          }
        }
      } catch (e) {}
      return null;
    }

    // Create a brand-new DSH session via DSH's sessions service and open it in the conversation panel
    function createAndOpenFreshDshSession(bindGameId) {
      if (layoutRef && typeof layoutRef.selectPanel === 'function') {
        try {
          layoutRef.selectPanel(null);
        } catch (e) {}
      }

      var workspaceId = resolvePrimaryWorkspaceId();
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
                await remoteCall('/bind', { gameId: bindGameId, dshSessionId: newSessionId });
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
          .catch(function () {
            return null;
          });
      }

      // Fallback if DSH services are not available: click New Session button in sidebar
      try {
        var newBtn = document.querySelector('button[aria-label="New session"]');
        if (!newBtn) {
          var buttons = document.querySelectorAll('button, a');
          for (var i = 0; i < buttons.length; i++) {
            var btn = buttons[i];
            var txt = (btn.textContent || '').trim();
            if (txt.indexOf('New Session') === 0 || txt.indexOf('新建会话') === 0) {
              newBtn = btn;
              break;
            }
          }
        }
        if (newBtn) {
          newBtn.click();
        }
      } catch (e) {}
      return Promise.resolve(null);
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

    function openBranchSession(result, gameId) {
      if (result.dshSessionId && uiWorkspaceRef) {
        currentDshSessionId = result.dshSessionId;
        sessionGameMap[result.dshSessionId] = gameId;
        uiWorkspaceRef.openSession(result.dshSessionId);
        return sharedStore.refresh(gameId, result.dshSessionId, false);
      }
      return createAndOpenFreshDshSession(gameId).then(function(id) { return sharedStore.refresh(gameId, id, false); });
    }

    // Switch DSH WebUI to a fresh native chat session and optionally send an initial message
    function openFreshNativeDshChatSession(promptTextToSend, bindGameId) {
      return createAndOpenFreshDshSession(bindGameId).then(function (newSessionId) {
        if (newSessionId && bindGameId) {
          return sharedStore.refresh(bindGameId, newSessionId, false).then(function () { submitPromptInDshSession(newSessionId, promptTextToSend); return newSessionId; });
        }
        return newSessionId;
      });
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

    function postTarven(endpoint, body) {
      var game = sharedStore.state && sharedStore.state.game;
      if (game && body && body.gameId === game.gameId && !body.branchId &&
          ['/feedback', '/entities/upsert', '/preference-correction'].indexOf(endpoint) !== -1) {
        body = Object.assign({}, body, { branchId: game.activeBranchId });
      }
      return remoteCall(endpoint, body);
    }

    function showToast(msg, type) {
      if (Toast && typeof Toast[type || 'success'] === 'function') {
        Toast[type || 'success'](msg);
      } else if (Toast && typeof Toast.info === 'function') {
        Toast.info(msg);
      }
    }

    function triggerStartNewStorySession() {
      if (isStartingNewStory) return Promise.resolve();
      isStartingNewStory = true;
      return postTarven('/games/co-create/start', {
        skipInitialLlmGreeting: true,
      })
        .then(function (res) {
          var createdGame = res && res.game;
          var createdGameId = createdGame && createdGame.gameId;
          return createAndOpenFreshDshSession(createdGameId).then(function (newSessionId) {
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
    function TarvenCodexTabView() {
      var snap = useSharedTarvenState();
      var state = snap.state;
      var activeGame = state && state.game;
      var cards = (state && state.cards) || [];
      var worldFiles = (state && state.worldFiles) || {};
      var characters = cards.filter(function (c) {
        return c.type === 'character';
      });
      var locations = cards.filter(function (c) {
        return c.type === 'location';
      });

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
          setTab('character');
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

      var listToRender = tab === 'character' ? characters : tab === 'location' ? locations : [];
      var selectedEntity = null;
      if (tab !== 'world' && listToRender.length > 0) {
        selectedEntity =
          listToRender.find(function (item) {
            return item.id === selectedId;
          }) || listToRender[0];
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
            showToast('已保存你对「' + targetName + '」的设定偏好与要求', 'success');
            setStance(null);
            setFreeText('');
            return sharedStore.refresh(activeGame.gameId);
          })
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
            tab !== 'world'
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
        creating && tab !== 'world'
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
              h('textarea', {
                className: 'tv-textarea',
                placeholder:
                  tab === 'character'
                    ? '描述TA的身份、气场、性格特征或与主角的渊源'
                    : '描述这里的风貌、气氛、历史细节或潜藏的秘密',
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
        tab === 'world'
          ? h(
              'div',
              { className: 'tv-codex-detail' },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                h('div', { className: 'tv-field-label' }, '世界观设定（WORLD.md）'),
                h('div', { className: 'tv-longtext-box' }, renderMarkdownOrText(worldFiles['WORLD.md']))
              ),
              worldFiles['STORY.md']
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                    h('div', { className: 'tv-field-label' }, '当前篇章纪要'),
                    h(
                      'div',
                      { className: 'tv-longtext-box' },
                      renderMarkdownOrText(worldFiles['STORY.md'])
                    )
                  )
                : null,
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
                          h('span', { className: 'tv-card-title' }, item.name),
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
                            selectedEntity.type === 'character' ? '人物档案' : '场景风物档案'
                          )
                        ),
                        renderMarkdownOrText(selectedEntity.content)
                      ),
                      h(
                        'div',
                        { className: 'tv-pref-box' },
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
    // Full-page view for story chapters, full narrative inspection, and branch rollback.
    // ============================================================================
    function TarvenTimelineTabView() {
      var snap = useSharedTarvenState();
      var state = snap.state;
      var activeGame = state && state.game;
      var checkpoints = (state && state.checkpoints) || [];
      var branches = (state && state.branches) || [];

      var _selectedTurn = useState(null);
      var selectedTurn = _selectedTurn[0];
      var setSelectedTurn = _selectedTurn[1];

      var _branchTitle = useState('');
      var branchTitle = _branchTitle[0];
      var setBranchTitle = _branchTitle[1];

      var _busy = useState(false);
      var busy = _busy[0];
      var setBusy = _busy[1];

      var selectedCheckpoint = null;
      if (checkpoints.length > 0) {
        selectedCheckpoint =
          checkpoints.find(function (cp) {
            return cp.turnNumber === selectedTurn;
          }) || checkpoints[checkpoints.length - 1];
      }

      function handleSwitchBranch(branchId) {
        if (!activeGame || branchId === activeGame.activeBranchId) return;
        setBusy(true);
        postTarven('/branches/switch', {
          gameId: activeGame.gameId,
          branchId: branchId,
        })
          .then(function (result) {
            showToast('已切换故事分支走向', 'success');
            return openBranchSession(result, activeGame.gameId);
          })
          .finally(function () {
            setBusy(false);
          });
      }

      function handleForkFromCheckpoint() {
        if (!activeGame || !selectedCheckpoint) return;
        setBusy(true);
        postTarven('/rollback', {
          gameId: activeGame.gameId,
          fromBranchId: selectedCheckpoint.branchId,
          targetTurnNumber: selectedCheckpoint.turnNumber,
          reasonDomain: 'plot',
          freeTextReason: branchTitle.trim() || undefined,
        })
          .then(function (result) {
            showToast('已从第 ' + selectedCheckpoint.turnNumber + ' 幕开启新的平行故事线', 'success');
            setBranchTitle('');
            return openBranchSession(result, activeGame.gameId);
          })
          .finally(function () {
            setBusy(false);
          });
      }

      return h(
        'div',
        { className: 'tv-peer-tab-view', 'data-testid': 'tarven-tab-timeline' },
        h(
          'div',
          { className: 'tv-peer-header' },
          h(
            'div',
            { className: 'tv-peer-title-group' },
            h(
              'span',
              { className: 'tv-peer-title' },
              activeGame ? '《' + activeGame.title + '》故事脉络' : '故事脉络与平行分支'
            ),
            h(
              'span',
              { className: 'tv-peer-sub' },
              '浏览每一幕完整叙事节点，随时从任意一幕分叉开启平行走向（原分支完整保留）'
            )
          ),
          branches.length > 0
            ? h(
                'div',
                { className: 'tv-tab-group' },
                branches.map(function (b) {
                  var isCurrent = activeGame && b.branchId === activeGame.activeBranchId;
                  var label = b.branchId === 'main' ? '主线故事' : b.name || '平行分支';
                  return h(
                    'button',
                    {
                      key: b.branchId,
                      type: 'button',
                      className: 'tv-chip' + (isCurrent ? ' tv-chip-active' : ''),
                      disabled: busy,
                      onClick: function () {
                        handleSwitchBranch(b.branchId);
                      },
                    },
                    label
                  );
                })
              )
            : null
        ),
        checkpoints.length === 0
          ? h(
              'div',
              { className: 'tv-longtext-box' },
              h('div', { className: 'tv-empty' }, '尚未留下章节节点，推进一幕剧情后即可在此回顾脉络与回溯分支。')
            )
          : h(
              'div',
              { className: 'tv-codex-grid' },
              h(
                'div',
                { className: 'tv-codex-sidebar' },
                checkpoints.map(function (cp) {
                  var isSelected =
                    selectedCheckpoint && selectedCheckpoint.turnNumber === cp.turnNumber;
                  var turnLabel = cp.turnNumber === 0 ? '开篇序章' : '第 ' + cp.turnNumber + ' 幕';
                  return h(
                    'button',
                    {
                      key: String(cp.checkpointId || cp.turnNumber),
                      type: 'button',
                      className: 'tv-card-row' + (isSelected ? ' tv-card-row-active' : ''),
                      onClick: function () {
                        setSelectedTurn(cp.turnNumber);
                      },
                    },
                    h(
                      'div',
                      { className: 'tv-card-row-main' },
                      h(
                        'span',
                        { className: 'tv-card-tile' },
                        IconClockOutlineRegular
                          ? h(IconClockOutlineRegular, { width: 16, height: 16 })
                          : cp.turnNumber
                      ),
                      h(
                        'div',
                        { className: 'tv-card-texts' },
                        h('span', { className: 'tv-card-title' }, turnLabel),
                        h(
                          'span',
                          { className: 'tv-card-sub' },
                          extractOneLinePreview('', cp.assistantText)
                        )
                      )
                    ),
                    IconChevronRightOutlineRegular
                      ? h(IconChevronRightOutlineRegular, {
                          width: 16,
                          height: 16,
                          style: { color: 'var(--dsw-alias-label-tertiary)', flexShrink: 0 },
                        })
                      : null
                  );
                })
              ),
              selectedCheckpoint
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
                        h(
                          'span',
                          { className: 'tv-peer-title' },
                          selectedCheckpoint.turnNumber === 0
                            ? '开篇序章'
                            : '第 ' + selectedCheckpoint.turnNumber + ' 幕正文回顾'
                        ),
                        h('span', { className: 'tv-dock-meta' }, '节点存档')
                      ),
                      renderMarkdownOrText(selectedCheckpoint.assistantText)
                    ),
                    h(
                      'div',
                      { className: 'tv-pref-box' },
                      h(
                        'div',
                        { className: 'tv-field-label' },
                        '从「第 ' +
                          selectedCheckpoint.turnNumber +
                          ' 幕」开辟平行走向（原故事线仍会完整保留）'
                      ),
                      h('input', {
                        className: 'tv-input',
                        placeholder: '选填：写下你想从这一幕尝试的不同抉择或改写方向……',
                        value: branchTitle,
                        onChange: function (e) {
                          setBranchTitle(e.target.value);
                        },
                      }),
                      h(
                        'div',
                        { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                        renderActionButton(
                          busy ? '正在回溯…' : '从此处重新抉择',
                          handleForkFromCheckpoint,
                          'primary',
                          busy
                        )
                      )
                    )
                  )
                : null
            )
      );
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
            showToast('已更新跨局阅读偏好', 'success');
            return sharedStore.refresh(activeGame.gameId);
          })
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
              '查看与调整本篇专属叙事方向，或管理在多篇故事中沉淀下来的跨局阅读审美'
            )
          ),
          h(
            'div',
            { className: 'tv-tab-group' },
            [
              { id: 'direction', label: '本篇故事基调' },
              { id: 'longterm', label: '跨局阅读喜好' },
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
                      '调整本篇故事的节奏或文风要求（仅对当前故事生效，不影响跨局喜好）'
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
                      '补充或修正跨局长期阅读偏好（可选）'
                    ),
                    h('textarea', {
                      className: 'tv-textarea',
                      placeholder: '选填：明确提出你在所有故事中长期偏好的文笔风格、人物塑造或叙事习惯……',
                      value: longTermNote,
                      onChange: function (e) {
                        setLongTermNote(e.target.value);
                      },
                    }),
                    h(
                      'div',
                      { style: { display: 'flex', justifyContent: 'flex-end' } },
                      renderActionButton(
                        busy ? '保存中…' : '更新跨局阅读喜好',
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
      var launchedRef = useRef ? useRef(false) : { current: false };

      useEffect(function () {
        if (launchedRef.current) return;
        launchedRef.current = true;
        if (layoutRef && typeof layoutRef.selectPanel === 'function') {
          try {
            layoutRef.selectPanel(null);
          } catch (e) {}
        }
        triggerStartNewStorySession();
      }, []);

      return h(
        'div',
        { className: 'tv-peer-tab-view' },
        h('div', { className: 'tv-empty' }, '正在开启新篇共创会话……')
      );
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
      if (props && props.session && props.session.subagent) return null;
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
      var hasStorySession = Boolean(state && state.activeBranch && state.activeBranch.nativeSessionBound);

      function handleFinishCoCreationAndOpenActOne() {
        if (busy || !activeGame || !isCoCreating) return;
        setBusy(true);
        postTarven('/games/confirm-co-creation', { gameId: activeGame.gameId })
          .then(function (res) {
            var finalGame = (res && res.game) || activeGame;
            var finalGameId = finalGame && finalGame.gameId;
            // Re-read the saved branch on an explicit click; revisiting the guide must not create another Story.
            return remoteCall('/state', { dshSessionId: currentSessionId }).then(function (latest) {
              var branch = latest && latest.activeBranch;
              if (branch && branch.nativeSessionBound && branch.dshSessionId) {
                return openBranchSession({ dshSessionId: branch.dshSessionId }, finalGameId);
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
    function TarvenAssistantMessageActions() {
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
        h(
          'button',
          {
            type: 'button',
            className: 'tv-msg-btn',
            onClick: function () {
              switchToConversationTab('故事脉络');
            },
          },
          IconBranchOutlineRegular ? h(IconBranchOutlineRegular, { width: 14, height: 14 }) : null,
          h('span', null, '回到此处')
        )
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

    async function apply(ctx) {
      await ctx.remote.$mount(require('dsh-tarven-plugin/remote').default);
      // A mounted Remote namespace is a separate Cordis dependency.
      // Capturing ctx.remote from the outer scope does not grant access to it.
      await ctx.inject(['remote.tarven'], applyUi);
    }

    function applyUi(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return;

      ctx.uiConversation.events.register(characterTurns);
      registerSlotCompat(ctx, 'conversation.chat.turnTail', { name: 'conversation.chat.turnTail', id: 'tarven-characters', order: 50 }, CharacterTurnCards);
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
    exports.inject = ['remote', 'slots', 'uiConversation', 'layout', 'sessions', 'workspaces', 'uiWorkspace'];
    exports.apply = apply;
    return module.exports;
  },
});
