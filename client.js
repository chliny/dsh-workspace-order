/**
 * Workspace pinning, client half.
 *
 * Two surfaces drive the same `pinned` field the Host ranks by:
 *
 * - the workspace row's ellipsis menu gains 置顶 / 取消置顶, and
 * - the settings page gains a multi-select of every workspace.
 *
 * The field is `.volatile()`, so a write lands in place and the Host reads it on
 * its next reorder. A fresh pin also moves the row itself, so the pin is visible
 * without waiting for the next activity event.
 *
 * @module dsh-workspace-order/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-workspace-order',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Row id as this bundle's patch declares it; also the settings namespace. */
    const ROW_ID = 'workspace-order'

    /** Both order modes, in the order the switch offers them. */
    const MODES = [
      { value: 'updated', title: '按最近更新排序', hint: '工作区分组跟随各自最新会话的活跃时间，有新消息就自动上浮' },
      { value: 'manual', title: '手动排序', hint: '插件不移动任何工作区，顺序保持你手动拖拽的样子；置顶仍生效' },
    ]

    /**
     * Read the pinned ids from a form snapshot.
     * @param snapshot - this entry's settings snapshot.
     * @returns the pinned workspace ids.
     */
    function pinnedOf(snapshot) {
      const value = snapshot?.value
      const pinned = value !== null && typeof value === 'object' ? value.pinned : undefined
      return Array.isArray(pinned) ? pinned : []
    }

    /**
     * Read the current mode from a form snapshot.
     * @param snapshot - this entry's settings snapshot.
     * @returns `updated` or `manual`.
     */
    function modeOf(snapshot) {
      const value = snapshot?.value
      const order = value !== null && typeof value === 'object' ? value.order : undefined
      return order === 'manual' ? 'manual' : 'updated'
    }

    /** One selectable row of the mode switch. */
    function ModeOption({ mode, active, disabled, onPick }) {
      const selected = mode.value === active
      return h('label', {
        style: {
          display: 'flex', alignItems: 'flex-start', gap: '10px',
          padding: '10px 12px', borderRadius: '8px',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.6 : 1,
          border: `1px solid ${selected ? 'var(--dsw-alias-border-accent, #4d6bfe)' : 'var(--dsw-alias-border, rgba(128,128,128,.3))'}`,
          background: selected ? 'var(--dsw-alias-bg-accent-weak, rgba(77,107,254,.08))' : 'transparent',
        },
      },
      h('input', {
        type: 'radio', name: 'workspace-order-mode', checked: selected, disabled,
        onChange: onPick, style: { marginTop: '2px' },
      }),
      h('span', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
        h('span', { style: { fontSize: '13px' } }, mode.title),
        h('span', { style: { fontSize: '12px', opacity: 0.65 } }, mode.hint),
      ))
    }

    /**
     * The settings page body: the mode switch.
     *
     * Pinning is driven from the workspace row's context menu, so this page only
     * carries the floating switch.
     * @param props - slot owner props carrying this entry's form and view.
     */
    function OrderSettings({ view, form }) {
      if (form === undefined || view !== 'page') return null
      const snapshot = form.state
      const disabled = snapshot?.writable !== true || snapshot.revision === undefined
      const active = modeOf(snapshot)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { style: { fontSize: '13px', fontWeight: 600 } }, '工作区排序方式'),
        h('div', { role: 'radiogroup', 'aria-label': '工作区排序方式', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          MODES.map(mode => h(ModeOption, {
            key: mode.value, mode, active, disabled,
            onPick: () => { void form.mutate([{ op: 'set', path: ['order'], value: mode.value }], snapshot.revision) },
          })),
        ),
      )
    }

    return {
      inject: ['slots', 'contextMenus', 'configForms', 'workspaces'],
      apply(ctx) {
        const form = () => ctx.configForms.get(ROW_ID)

        /** Read the pinned ids from the shared form, wherever a surface needs them. */
        const pinnedNow = () => pinnedOf(form().getSnapshot())

        /**
         * Move one workspace to the head of the durable order, so a fresh pin is
         * visible at once instead of waiting for the next activity event.
         */
        const raise = async (workspaceId) => {
          const snapshot = ctx.workspaces.list.getSnapshot()
          const head = snapshot.items[0]?.workspaceId
          if (head === undefined || head === workspaceId) return
          await ctx.workspaces.insertBefore(workspaceId, head)
        }

        ctx.effect(() => ctx.contextMenus.register({
          id: 'workspace-order.pin', target: 'workspace', order: 200,
          // `observe` takes ObservableSnapshots, so only the shared workspace
          // source qualifies here; the pin list is re-read in `resolve`, which
          // already runs on every opening.
          observe: () => [ctx.workspaces.list],
          resolve: ({ workspaceId }) => {
            const pinned = pinnedNow()
            const isPinned = pinned.includes(workspaceId)
            return [{
              id: isPinned ? 'unpin' : 'pin',
              label: isPinned ? '取消置顶' : '置顶',
              // Same glyphs the Session pin uses; both keys are registered by
              // the workspace UI's own `contextMenu.icon` entries.
              icon: { key: isPinned ? 'workspace.unpin' : 'workspace.pin' },
              async run() {
                const next = isPinned
                  ? pinned.filter(id => id !== workspaceId)
                  : [...pinned, workspaceId]
                await form().set('pinned', next)
                if (!isPinned) await raise(workspaceId)
              },
            }]
          },
        }), 'workspace-order: pin menu action')

        ctx.slots.inject('plugins.row.config', () => ctx.slots.register(
          { name: 'plugins.row.config', key: `dsh-workspace-order#${ROW_ID}` },
          OrderSettings,
        ))
      },
    }
  },
})
