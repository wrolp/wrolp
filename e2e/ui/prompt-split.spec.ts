import { test, expect } from '@playwright/test'
import { splitPromptCommand } from '../../src/components/terminal/promptLine'

test.describe('splitPromptCommand prompt glyphs', () => {
  test('a decorative glyph is split off the command', () => {
    for (const glyph of ['\uf054', '➜', '❮', 'λ']) {
      expect(splitPromptCommand(`${glyph}  ls`)).toEqual({ prompt: `${glyph}  `, command: 'ls' })
    }
  })

  test('the known markers keep winning', () => {
    expect(splitPromptCommand('❯ ls')).toEqual({ prompt: '❯ ', command: 'ls' })
    expect(splitPromptCommand('[root@sip /srv]# ls')).toEqual({
      prompt: '[root@sip /srv]# ',
      command: 'ls',
    })
  })

  test('a glyph prompt carrying a path is left alone', () => {
    // robbyrussell renders the cwd after the glyph; splitting there would
    // recolour (and record) the prompt's own path as a command.
    expect(splitPromptCommand('➜  /opt ls').prompt).toBe('')
    expect(splitPromptCommand('➜  ~/proj ls').prompt).toBe('')
    expect(splitPromptCommand('➜  ./run.sh').prompt).toBe('')
  })

  test('a rendered powerline prompt is not read as a glyph prompt', () => {
    // powerlevel10k draws its segments on the command's row. The rounded cap
    // (U+E0B6) is only the first segment's end, with icons and separators after
    // it: splitting there hands the rest of the prompt to the input-line
    // colorizer as typed text, whose `\x1b[0m` on every blank wipes the
    // segments' background colours (user screenshot 2026-12-28).
    for (const row of [
      '\ue0b6 \uf31b  \ue0b4  \uf015 ~ \ue0b4 ls',
      '\ue0b4 \uf31b ls',
      '\uf054 \uf04a ls',
      '➜ \uf31b ls',
    ]) {
      expect(splitPromptCommand(row).prompt).toBe('')
    }
  })

  test('commands are never mistaken for glyphs', () => {
    expect(splitPromptCommand('git commit -m "中文"').prompt).toBe('')
    expect(splitPromptCommand('部署 ls').prompt).toBe('')
    expect(splitPromptCommand('').command).toBe('')
  })
})
