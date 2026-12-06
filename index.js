/**
 * Keep the sidebar's workspace groups sorted by each group's newest activity.
 *
 * `orderBy: 'updated'` only sorts the Sessions inside a workspace; the groups
 * themselves render in the durable registry order (`global.workspaceIds`), so a
 * busy workspace parked behind an idle one stays parked. There is no client-side
 * workspace sort and no reorder event to subscribe to, so this row rewrites the
 * durable order instead: the shipped sidebar tree re-renders from
 * `domain/changed` → `{type: 'order'}` with no client code involved.
 *
 * Recency is taken from four signals: `api-session/activity` (user-authored
 * messages, emitted by `dsh-api-session-controller`, whose timestamp is the
 * same `updatedAt` the Session list sorts by), `approval/request` and
 * `user-questions/request` (the user must decide something), and
 * `api-session/status` with `running === false` (the turn ended and the
 * Session is back to the user). Each workspace keeps the newest timestamp it
 * has been seen with; a workspace with no observed activity yet has no rank
 * and simply stays where it is, so the order converges as activity arrives
 * rather than being rewritten wholesale at startup.
 *
 * @module dsh-workspace-order
 */

import z from '@deepseek-ai/schemastery'

/** The registry this row reorders. */
export const inject = ['workspaceRegistry']

/**
 * Row configuration — the plugin's switch and its pinned workspaces.
 *
 * `order` and `pinned` are `.volatile()`: the settings page writes them in place
 * and this instance reads the live values through `get()`, so changing either
 * neither restarts the plugin nor loses the recency it has already observed.
 * Only volatile fields reach the settings page, which is why both carry the
 * marker.
 */
export const Config = z.object({
  order: z.union([z.const('updated'), z.const('manual')])
    .default('updated')
    .description('updated = 工作区分组跟随最新活跃时间自动上浮；manual = 保持手动拖拽顺序')
    .volatile(),
  pinned: z.array(z.string())
    .default([])
    .description('置顶的工作区 id；置顶组固定在最前，组内仍按最近活跃排序')
    .volatile(),
})

/**
 * Install the activity-driven reorder.
 * @param ctx - the plugin context carrying the workspace registry.
 * @param config - the row configuration; both fields are read live.
 */
export function apply(ctx, config) {
  /**
   * The switch's current value.
   * @returns `true` while groups should follow activity.
   */
  const enabled = () => (config.order.get?.() ?? config.order) !== 'manual'
  /**
   * The pinned workspace ids, as the settings page currently holds them.
   * @returns the pinned ids.
   */
  const pinnedIds = () => {
    const pinned = config.pinned?.get?.() ?? config.pinned
    return Array.isArray(pinned) ? pinned : []
  }
  /** Newest activity timestamp observed per workspace id; never decreases. */
  const newest = new Map()
  /** The pin list as last seen, so a pin edit is distinguishable from activity. */
  let lastPins = pinnedIds().join(',')
  /** Serializes the moves so one event's order is not computed on a stale read. */
  let moves = Promise.resolve()

  /**
   * Read the current durable order.
   * @returns the ordered workspaces, or `undefined` while the registry is still
   *   starting up (`[Service.init]` has not finished opening storage).
   */
  function currentOrder() {
    try {
      return ctx.workspaceRegistry.list()
    } catch {
      return undefined
    }
  }

  /**
   * Order the given ids: pinned first, then the rest, each newest-first and
   * leaving unranked ids after the ranked ones in their current relative order.
   *
   * Under `manual` the recency ranking is skipped and the existing order inside
   * each block is preserved, so the switch really does stop automatic floating
   * while the pinned block is still lifted to the front.
   * @param ids - the current durable order.
   * @returns the target order.
   */
  function targetOrder(ids) {
    const pinned = new Set(pinnedIds())
    let ordered = ids
    if (enabled()) {
      const ranked = ids.filter(id => newest.has(id))
      ranked.sort((left, right) => newest.get(right) - newest.get(left))
      ordered = [...ranked, ...ids.filter(id => !newest.has(id))]
    }
    // Pinned groups stay above every unpinned one; inside each of the two
    // blocks the order is untouched, so a busy pinned group still floats above
    // an idle one without ever crossing into the unpinned block.
    return [
      ...ordered.filter(id => pinned.has(id)),
      ...ordered.filter(id => !pinned.has(id)),
    ]
  }

  /**
   * Move one workspace to its place in the target order, in a single write.
   * @param id - the workspace whose rank just changed.
   */
  async function place(id) {
    const workspaces = currentOrder()
    if (workspaces === undefined) return
    const ids = workspaces.map(workspace => workspace.id)
    const target = targetOrder(ids)
    const to = target.indexOf(id)
    if (to < 0 || ids[to] === id) return
    // `insertBefore` drops the id first, so the anchor is the element that must
    // follow it. That is the FIRST later element of `target` which currently
    // sits after the destination slot — using `target[to + 1]` blindly would
    // drop it next to a workspace that is itself still out of place.
    const rest = new Set(target.slice(to + 1))
    const anchor = ids.slice(to).find(later => later !== id && rest.has(later))
    await ctx.workspaceRegistry.insertBefore(id, anchor)
  }

  /**
   * The ids already in the right relative order, i.e. the longest subsequence of
   * the live order that also appears in the target order in the same sequence.
   *
   * Mapping the live order onto target indexes turns this into a longest
   * increasing subsequence, so every id NOT in the result is one that has to
   * move — which is exactly the minimum number of `insertBefore` calls.
   * @param live - the current order.
   * @param target - the wanted order.
   * @returns the set of ids that can stay put.
   */
  function stableIds(live, target) {
    const rank = new Map(target.map((id, index) => [id, index]))
    const indexes = live.filter(id => rank.has(id)).map(id => rank.get(id))
    // `tails[length]` is the smallest possible tail index for a run of that
    // length; `previous` walks the winning run back.
    const tails = []
    const previous = new Array(indexes.length)
    let best = -1
    for (let index = 0; index < indexes.length; index += 1) {
      let low = 0
      let high = tails.length
      while (low < high) {
        const middle = (low + high) >> 1
        if (indexes[tails[middle]] < indexes[index]) low = middle + 1
        else high = middle
      }
      previous[index] = low > 0 ? tails[low - 1] : -1
      tails[low] = index
      if (low === tails.length - 1) best = index
    }
    const stable = new Set()
    for (let at = best; at >= 0; at = previous[at]) stable.add(live[at])
    return stable
  }

  /**
   * Rewrite the durable order to the current target order.
   *
   * A pin moves several workspaces at once and a volatile write notifies nobody,
   * so this runs on the next activity event rather than immediately; the client
   * additionally moves a freshly pinned workspace itself, which is what makes the
   * pin appear without waiting for one.
   */
  async function realign() {
    const workspaces = currentOrder()
    if (workspaces === undefined) return
    const target = targetOrder(workspaces.map(workspace => workspace.id))
    // Each `insertBefore` rewrites the whole registry, so an order that already
    // matches costs nothing.
    if (target.every((id, index) => workspaces[index].id === id)) return
    // A single pin shifts every later position, so comparing slot by slot would
    // rewrite the whole list. The ids already in the right RELATIVE order are the
    // longest common subsequence of both orders; every id outside it is one that
    // must move, which is the minimum `insertBefore` count. Walking backward
    // keeps each moved id's anchor already placed, since the suffix is settled.
    const stable = stableIds(workspaces.map(workspace => workspace.id), target)
    for (let index = target.length - 1; index >= 0; index -= 1) {
      const id = target[index]
      if (stable.has(id)) continue
      const current = currentOrder()
      if (current === undefined) return
      if (current[index]?.id === id) continue
      await ctx.workspaceRegistry.insertBefore(id, target[index + 1])
    }
  }

  /**
   * Record one activity timestamp for the Workspace that owns a Session.
   *
   * Every trigger funnels through here. A user message carries its durable
   * message time; an approval, a question, or a finished turn carries `now`.
   * A Session outside every Workspace has no group to move and is ignored.
   * @param sessionId - the Session whose activity was observed.
   * @param updatedAt - the moment its Workspace is ranked by.
   */
  function observe(sessionId, updatedAt) {
    const workspaces = currentOrder()
    if (workspaces === undefined) return
    // A deleted Workspace leaves its rank behind; the live set is already in
    // hand here, so drop those entries and keep the map bounded by the
    // workspaces that still exist.
    const live = new Set(workspaces.map(workspace => workspace.id))
    for (const id of newest.keys()) if (!live.has(id)) newest.delete(id)
    // Archiving hides a Session from every grouping surface but keeps its
    // `sessionIds` slot, so an archived Session still has an owner Workspace and
    // still reports activity for it — same as `bootstrap`, which ranks by every
    // stored header without consulting the archive set.
    const owner = workspaces.find(workspace => workspace.sessionIds.includes(sessionId))
    if (owner === undefined) return
    if (updatedAt > (newest.get(owner.id) ?? 0)) newest.set(owner.id, updatedAt)
    // A pin change is only observable by comparison: the volatile field notifies
    // nobody, so the last seen list is what tells a pin edit from plain activity.
    const pins = pinnedIds().join(',')
    const pinsChanged = pins !== lastPins
    lastPins = pins
    // Under `manual` nothing floats, so only a pin edit is worth a rewrite. With
    // floating on, the active workspace moves to its slot in one write, and a pin
    // edit re-derives the whole order because it moves a whole block.
    if (!enabled() && !pinsChanged) return
    moves = moves.then(() => (pinsChanged ? realign() : place(owner.id))).catch((error) => {
      ctx.logger.warn(`workspace-order: could not reorder "${owner.id}": ${String(error)}`)
    })
  }

  /**
   * Whether this Session can put a decision to the user.
   *
   * A delegated child cannot: the subagent runtime pins its approval policy to
   * `never`, so its approvals resolve without the answerer chain, and its
   * questions are rejected before the waterfall. Its completion must not pull
   * the owning Workspace up. An unknown Session is treated as ordinary.
   * @param session - the live Session, when the registry exposes it.
   * @returns `true` for a Session whose asks reach the user.
   */
  function canReachUser(session) {
    return session?.header.origin !== 'subagent'
  }

  /** The live Session for one identity, when the `sessions` service is present. */
  function sessionOf(sessionId) {
    return ctx.get('sessions')?.get(sessionId)
  }

  ctx.effect(() => ctx.on('api-session/activity', (sessionId, updatedAt) => {
    observe(sessionId, updatedAt)
  }), 'workspace-order.sessionActivity()')

  // An approval is put to the answerer chain from inside the running turn. The
  // listener must PREPEND: the Remote forwarder claims the waterfall and waits
  // for the browser, so a listener registered after it would never run. The
  // `never` policy returns before dispatching, which is also what keeps
  // delegated children's automatic rejections out of this path.
  ctx.effect(() => ctx.on('approval/request', (request, next) => {
    try {
      const session = request.agent.session
      if (canReachUser(session)) observe(session.id, Date.now())
    } catch (error) {
      // The ranking must never fail a decision that is waiting for the user.
      ctx.logger.warn(`workspace-order: could not rank an approval: ${String(error)}`)
    }
    return next()
  }, { prepend: true }), 'workspace-order.approvalRequest()')

  // A question is the same seam: the same prepend and the same containment.
  // `agent` is absent when a non-Agent caller asks, and such a request has no
  // Workspace to rank.
  ctx.effect(() => ctx.on('user-questions/request', (request, next) => {
    try {
      const session = request.agent?.session
      if (session !== undefined && canReachUser(session)) observe(session.id, Date.now())
    } catch (error) {
      ctx.logger.warn(`workspace-order: could not rank a question: ${String(error)}`)
    }
    return next()
  }, { prepend: true }), 'workspace-order.userQuestion()')

  // The turn ended and the Agent is idle: `api-session/status` is the same
  // running flag the sidebar's completed/idle status reads.
  ctx.effect(() => ctx.on('api-session/status', (sessionId, running) => {
    if (running) return
    if (!canReachUser(sessionOf(sessionId))) return
    observe(sessionId, Date.now())
  }), 'workspace-order.sessionIdle()')
}
