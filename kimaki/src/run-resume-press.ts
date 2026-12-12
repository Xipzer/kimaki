// Fork: a press on a Resume button (run-resume.ts holds the pure part the reducer uses).
import { MessageFlags, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js'

import { oc, type Bot } from './bot.ts'
import { asSubtext } from './format-parts.ts'
import type { InteractionRoutes } from './interaction-context.ts'
import { createLogger } from './logger.ts'
import { interrupt } from './prompt.ts'
import { RUN_RESUME_PREFIX, resumeNote, type ResumeMark } from './run-resume.ts'
import { takeChoice } from './mirror-choice.ts'

const logger = createLogger('RESUME')

const LOGIN_STEPS = 'Log in again: run `/login` in this server, or `kimaki login <provider>` in a terminal on the machine that runs this session. Then press Resume on the failure line.'

async function press(bot: Bot, interaction: ButtonInteraction | StringSelectMenuInteraction) {
  const [attempt = '', cause = '', ...rest] = interaction.customId.slice(RUN_RESUME_PREFIX.length).split(':')
  const sessionId = bot.store.getState().roots[interaction.channelId]
  // Not a thread this bot serves: leave the press to the bot that does.
  if (!sessionId) return
  if (cause === 'login') {
    return interaction.reply({ content: LOGIN_STEPS, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  const view = bot.store.getState().threads[interaction.channelId]
  // A run waiting to retry is stopped first; a failed one has already stopped.
  const waiting = view?.waiting?.attempt === attempt ? view.waiting : null
  const failure = waiting ?? view?.failure
  if (!failure || failure.attempt !== attempt || (view?.turn && !waiting)) {
    // From before a restart, or a run has started since: the button has nothing left to do.
    const line = view?.turn ? 'A newer run started' : 'This Resume button has expired'
    return interaction.update({ content: `${interaction.message.content}\n${asSubtext(line)}`, components: [] }).catch(() => undefined)
  }
  await interaction.deferUpdate().catch(() => undefined)
  // Both views close from the same OpenCode synthetic event. Claim before
  // interrupting or switching models: either can otherwise happen twice.
  const taken = await takeChoice(bot,{kind:'resume',id:`${sessionId}:${attempt}`,sessionId,label:'Resume'})
  if (!taken.chosen) return
  if (waiting && view?.turn) {
    const stopped = await interrupt(bot, sessionId)
    if (stopped instanceof Error) {
      logger.warn(`retry now of ${sessionId}`, stopped)
      return interaction.followUp({ content: `Could not stop the waiting run: ${stopped.message}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
    }
  }
  const model = interaction.isStringSelectMenu() ? interaction.values[0] : rest.length ? rest.join(':') : undefined
  if (model) {
    const [providerID, ...idParts] = model.split('/')
    const switched = await oc(bot, 'session.switchModel', (client) => client.session.switchModel({ sessionID: sessionId, model: { providerID: providerID!, id: idParts.join('/') } }))
    if (switched instanceof Error) {
      logger.warn(`resume of ${sessionId} on ${model}`, switched)
      return interaction.followUp({ content: `Could not switch to ${model}: ${switched.message}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
    }
  }
  const by = interaction.member && 'displayName' in interaction.member ? interaction.member.displayName : interaction.user.username
  const mark: ResumeMark = { attempt, by, ...(model && { model }) }
  const sent = await oc(bot, 'session.synthetic', (client) => client.session.synthetic({ sessionID: sessionId, text: resumeNote(failure), description: 'Resume after a failed run', metadata: { kimakiResume: mark }, delivery: 'steer', resume: true }))
  if (sent instanceof Error) {
    logger.warn(`resume of ${sessionId}`, sent)
    return interaction.followUp({ content: `Could not resume: ${sent.message}`, flags: MessageFlags.Ephemeral }).catch(() => undefined)
  }
  logger.log(`session ${sessionId} resumed by ${by} after ${failure.cause} failure${model ? ` on ${model}` : ''}`)
}

export const runResumeRoutes: InteractionRoutes = {
  buttons: { [RUN_RESUME_PREFIX]: press },
  selects: { [RUN_RESUME_PREFIX]: press },
}
