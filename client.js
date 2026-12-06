/**
 * dsh-r18-roleplay —— Client 半边：合成器上方的装配状态卡。
 *
 * 只在「可以干的鱼~❤」（r18-roleplay）模式的会话里出现：卡片每 3 秒问一次 Host 的
 * GET /dsh-r18/state?id=<sessionId>，Host 认为这个会话不是本模式就回 { active: false }，
 * 卡片直接不渲染 —— 别的模式的会话里它完全不占位。
 *
 * 数据全部来自 Host（读的是同一份记忆文件），Client 不做任何推算。
 */

window.__ModuleLoader__.load({
  id: 'dsh-r18-roleplay',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const ENDPOINT = '/dsh-r18/state';
    const POLL_MS = 3000;

    const isZh = String((typeof navigator !== 'undefined' && navigator.language) || '')
      .toLowerCase().startsWith('zh');
    const T = isZh
      ? {
        title: '四层装配',
        turn: '轮次',
        cursor: '游标',
        summary: '摘要',
        facts: '事实',
        threads: '线索',
        pending: '待摘要',
        ready: '已达标',
        empty: '—',
      }
      : {
        title: 'Layers',
        turn: 'Turns',
        cursor: 'Cursor',
        summary: 'Sum',
        facts: 'Facts',
        threads: 'Threads',
        pending: 'Pending',
        ready: 'ready',
        empty: '—',
      };

    function tone(color) {
      return { color, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' };
    }

    function Chip(props) {
      return h('span', {
        style: {
          flex: '0 0 auto',
          padding: '1px 8px',
          borderRadius: '999px',
          border: '1px solid ' + (props.color || 'var(--dsw-alias-border-l2)'),
          color: props.color || 'var(--dsw-alias-label-secondary)',
          fontSize: '11px',
          lineHeight: '16px',
        },
      }, props.children);
    }

    function Row(props) {
      return h('div', {
        style: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, whiteSpace: 'nowrap' },
      }, props.children);
    }

    function Label(props) {
      return h('span', { style: { color: 'var(--dsw-alias-label-tertiary)', flex: '0 0 auto' } }, props.children);
    }

    function Value(props) {
      return h('span', { style: tone('var(--dsw-alias-label-secondary)') }, props.children);
    }

    function Bar(props) {
      const pct = Math.max(0, Math.min(100, Number(props.pct) || 0));
      return h('div', {
        style: {
          flex: '1 1 auto',
          height: '4px',
          minWidth: '48px',
          borderRadius: '2px',
          background: 'var(--dsw-alias-bg-layer-2)',
          overflow: 'hidden',
        },
      }, h('div', {
        style: {
          width: pct + '%',
          height: '100%',
          borderRadius: '2px',
          background: props.color || 'var(--dsw-alias-brand-primary)',
          transition: 'width 600ms ease',
        },
      }));
    }

    function R18Card(props) {
      const [snapshot, setSnapshot] = React.useState(null);
      const sessionId = props && props.sessionId;

      React.useEffect(() => {
        if (!sessionId) {
          setSnapshot(null);
          return undefined;
        }
        let cancelled = false;
        let timer = 0;

        const tick = () => {
          fetch(ENDPOINT + '?id=' + encodeURIComponent(sessionId), { cache: 'no-store' })
            .then((response) => (response.ok ? response.json() : null))
            .then((data) => {
              if (cancelled) return;
              setSnapshot(data && data.active && data.state ? data : null);
            })
            .catch(() => { if (!cancelled) setSnapshot(null); })
            .finally(() => { if (!cancelled) timer = window.setTimeout(tick, POLL_MS); });
        };

        tick();
        return () => {
          cancelled = true;
          window.clearTimeout(timer);
        };
      }, [sessionId]);

      if (!snapshot) return null;
      const s = snapshot.state;
      const pending = s.pending;
      const pendingPct = pending && s.batch > 0 ? (pending.length / s.batch) * 100 : 0;
      const pendingColor = pending && pending.ready
        ? 'var(--dsw-alias-state-warn-primary)'
        : 'var(--dsw-alias-brand-primary)';

      return h('div', {
        'data-r18-roleplay': String(s.cursor),
        style: {
          boxSizing: 'border-box',
          margin: '0 auto 6px',
          maxWidth: 'var(--dsh-conversation-content-width, 760px)',
          padding: '8px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          borderRadius: '10px',
          border: '1px solid var(--dsw-alias-border-l2)',
          background: 'var(--dsw-alias-card-fill)',
          color: 'var(--dsw-alias-label-secondary)',
          fontSize: '12px',
          lineHeight: '16px',
          fontVariantNumeric: 'tabular-nums',
        },
      },
      h(Row, null,
        h(Chip, { color: 'var(--dsw-alias-brand-primary)' }, T.title),
        h(Label, null, T.turn),
        h(Value, null, String(s.closedTurn)),
        h(Label, null, T.cursor),
        h(Value, null, String(s.cursor)),
        h(Label, null, T.summary),
        h(Value, null, String(s.summaries)),
        h(Label, null, T.facts),
        h(Value, null, String(s.facts)),
        h(Label, null, T.threads),
        h(Value, null, String(s.openThreads))),

      h(Row, null,
        h(Label, null, T.pending),
        h(Bar, { pct: pendingPct, color: pendingColor }),
        h(Value, null, pending
          ? `${pending.from}—${pending.to}（${pending.length}/${s.batch}）${pending.ready ? ' · ' + T.ready : ''}`
          : T.empty)));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'r18-roleplay-card',
          order: 10,
          inject: (sessionId) => ({ sessionId }),
        }, R18Card));
      },
    };
  },
});
