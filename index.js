/**
 * Host half of the Intent-Router bundle.
 *
 * Registers the Session projection first, then exposes the human command and
 * the model-facing tool only after the projection handle is ready.
 */

import { projectionDefinition } from './src/projection.js'
import { registerActions } from './src/commands.js'
import { registerAlignment } from './src/tool.js'

export const name = 'dsh-intent-router'

/** Required Host services; root checks use the optional `subagents` service at write time. */
export const inject = ['sessionProjections', 'commands', 'tools']

const registeredContexts = new WeakSet()

export async function apply(ctx) {
  if (registeredContexts.has(ctx)) return
  registeredContexts.add(ctx)
  try {
    const projections = ctx.get('sessionProjections')
    const commands = ctx.get('commands')
    const tools = ctx.get('tools')
    if (projections === undefined || commands === undefined || tools === undefined) {
      throw new Error('Intent-Router requires sessionProjections, commands, and tools services')
    }
    const projectionHandle = await projections.register(projectionDefinition)
    registerActions(ctx, projectionHandle)
    registerAlignment(ctx, projectionHandle)
    ctx.effect(() => () => {
      registeredContexts.delete(ctx)
    }, 'intent-router: registration lifetime')
  } catch (error) {
    registeredContexts.delete(ctx)
    throw error
  }
}
