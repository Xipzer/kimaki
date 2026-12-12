import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { mentionLinks } from './mention-links.ts'

test('the same authored message reaches each chat with its own user ID, including edits and file captions', () => {
  const root = mkdtempSync(join(tmpdir(), 'aliases-'))
  try {
    const hubDir = mkdtempSync(join(root, 'hub-')), discordDir = mkdtempSync(join(root, 'discord-'))
    const discord = mentionLinks(discordDir, [hubDir], false)
    const hub = mentionLinks(hubDir, [discordDir], true)
    hub.update([{ hubId:'100', discordId:'200', name:'Robin' }])
    hub.remember('300', 'Taylor')
    const content = 'Hi <@100> and <@!200> and <@300>. <#300> <@&300>'
    const text = JSON.stringify({content, components:[{type:10,content}], allowed_mentions:{users:['100']},custom_id:'<@100>'})
    const edited = JSON.parse(discord.body(text))
    expect(edited.content).toBe('Hi <@200> and <@!200> and @Taylor. <#300> <@&300>')
    expect(edited.components[0].content).toBe(edited.content)
    expect(edited.allowed_mentions.users).toEqual(['200'])
    expect(edited.custom_id).toBe('<@100>')
    expect(hub.forAgent('100')).toBe('200')
    const form = new FormData()
    form.append('payload_json', JSON.stringify({content:'Hi <@!200>'}))
    form.append('files[0]',new Blob(['<@200>']),'notes.txt')
    const translated = hub.body(form)
    expect(JSON.parse(String(translated.get('payload_json'))).content).toBe('Hi <@100>')
    expect((translated.get('files[0]') as File).size).toBe(6)
    expect(JSON.parse(discord.body('{"content":"<@999>"}')).content).toBe('@user-999')
  } finally { rmSync(root,{recursive:true}) }
})
